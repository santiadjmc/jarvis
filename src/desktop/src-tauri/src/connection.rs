use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{self, Bytes, Message};
use url::Url;

use crate::backoff::{classify_close, Backoff, CloseAction};
use crate::framing;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ConnectError {
    #[error("enter the server address")]
    EmptyUrl,
    #[error("that does not look like a server address: {0}")]
    InvalidUrl(String),
    #[error("unsupported address scheme \"{0}\"; use http, https, ws or wss")]
    UnsupportedScheme(String),
    #[error("enter the API key")]
    MissingKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SendError {
    #[error("the connection is not open")]
    NotConnected,
    #[error("the connection was closed")]
    Closed,
    #[error(transparent)]
    Framing(#[from] framing::FramingError),
}

pub fn normalize_url(raw: &str) -> Result<String, ConnectError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ConnectError::EmptyUrl);
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let mut url = Url::parse(&with_scheme).map_err(|e| ConnectError::InvalidUrl(e.to_string()))?;
    let scheme = match url.scheme() {
        "http" | "ws" => "ws",
        "https" | "wss" => "wss",
        other => return Err(ConnectError::UnsupportedScheme(other.to_string())),
    };
    if url.host_str().is_none_or(str::is_empty) {
        return Err(ConnectError::InvalidUrl(trimmed.to_string()));
    }
    url.set_scheme(scheme)
        .map_err(|_| ConnectError::InvalidUrl(trimmed.to_string()))?;
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);
    if url.path().is_empty() || url.path() == "/" {
        url.set_path("/ws");
    }
    Ok(url.to_string())
}

#[derive(Clone)]
pub struct Credentials {
    url: String,
    key: String,
}

impl Credentials {
    pub fn new(url: &str, key: &str) -> Result<Self, ConnectError> {
        let url = normalize_url(url)?;
        let key = key.trim();
        if key.is_empty() {
            return Err(ConnectError::MissingKey);
        }
        Ok(Self {
            url,
            key: key.to_string(),
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn key(&self) -> &str {
        &self.key
    }
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credentials")
            .field("url", &self.url)
            .field("key", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkState {
    Idle,
    Connecting,
    Open,
    Reconnecting,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FailureKind {
    Refused,
    Dns,
    Timeout,
    Tls,
    Http,
    Protocol,
    Dropped,
    Network,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEvent {
    pub state: LinkState,
    pub attempt: u32,
    pub delay_ms: Option<u64>,
    pub code: Option<u16>,
    pub reason: Option<String>,
    pub will_reconnect: bool,
    pub failure: Option<FailureKind>,
    pub detail: Option<String>,
    pub http_status: Option<u16>,
}

impl StatusEvent {
    pub fn new(state: LinkState) -> Self {
        Self {
            state,
            attempt: 0,
            delay_ms: None,
            code: None,
            reason: None,
            will_reconnect: false,
            failure: None,
            detail: None,
            http_status: None,
        }
    }
}

pub trait EventSink: Send + Sync + 'static {
    fn status(&self, event: StatusEvent);
    fn text(&self, data: String);
    fn binary(&self, data: Vec<u8>);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Heartbeat {
    pub ping_interval: Duration,
    pub idle_timeout: Duration,
}

impl Default for Heartbeat {
    fn default() -> Self {
        Self {
            ping_interval: Duration::from_secs(25),
            idle_timeout: Duration::from_secs(60),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ConnectOptions {
    pub retry_initial: bool,
    pub backoff: Backoff,
    pub heartbeat: Heartbeat,
    pub connect_timeout: Duration,
}

impl Default for ConnectOptions {
    fn default() -> Self {
        Self {
            retry_initial: false,
            backoff: Backoff::default(),
            heartbeat: Heartbeat::default(),
            connect_timeout: Duration::from_secs(10),
        }
    }
}

enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
}

#[derive(Clone)]
struct Emitter {
    sink: Arc<dyn EventSink>,
    status: Arc<Mutex<StatusEvent>>,
}

impl Emitter {
    fn status(&self, event: StatusEvent) {
        let mut guard = self.status.lock().unwrap_or_else(|e| e.into_inner());
        *guard = event.clone();
        drop(guard);
        self.sink.status(event);
    }
}

pub struct ConnectionHandle {
    outgoing: mpsc::UnboundedSender<Outgoing>,
    shutdown: watch::Sender<bool>,
    status: Arc<Mutex<StatusEvent>>,
    credentials: Credentials,
}

impl ConnectionHandle {
    pub fn status(&self) -> StatusEvent {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn credentials(&self) -> &Credentials {
        &self.credentials
    }

    fn ensure_open(&self) -> Result<(), SendError> {
        match self.status().state {
            LinkState::Open => Ok(()),
            LinkState::Closed => Err(SendError::Closed),
            _ => Err(SendError::NotConnected),
        }
    }

    pub fn send_text(&self, text: String) -> Result<(), SendError> {
        self.ensure_open()?;
        self.outgoing
            .send(Outgoing::Text(text))
            .map_err(|_| SendError::Closed)
    }

    pub fn send_binary(&self, data: Vec<u8>) -> Result<(), SendError> {
        self.ensure_open()?;
        self.outgoing
            .send(Outgoing::Binary(data))
            .map_err(|_| SendError::Closed)
    }

    pub fn send_audio(&self, request_id: &str, seq: u32, payload: &[u8]) -> Result<(), SendError> {
        let frame = framing::encode(request_id, seq, payload)?;
        self.send_binary(frame)
    }

    pub fn close(&self) {
        let _ = self.shutdown.send(true);
    }
}

impl Drop for ConnectionHandle {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

pub fn spawn(
    credentials: Credentials,
    options: ConnectOptions,
    sink: Arc<dyn EventSink>,
) -> ConnectionHandle {
    let (outgoing_tx, outgoing_rx) = mpsc::unbounded_channel();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let status = Arc::new(Mutex::new(StatusEvent::new(LinkState::Connecting)));
    let runner = Runner {
        credentials: credentials.clone(),
        options,
        emitter: Emitter {
            sink,
            status: status.clone(),
        },
        outgoing: outgoing_rx,
        shutdown: shutdown_rx,
    };
    tokio::spawn(runner.run());
    ConnectionHandle {
        outgoing: outgoing_tx,
        shutdown: shutdown_tx,
        status,
        credentials,
    }
}

struct Failure {
    kind: FailureKind,
    detail: String,
    http_status: Option<u16>,
}

struct SessionEnd {
    opened: bool,
    shutdown: bool,
    code: Option<u16>,
    reason: Option<String>,
    failure: Option<Failure>,
}

impl SessionEnd {
    fn shutdown(opened: bool) -> Self {
        Self {
            opened,
            shutdown: true,
            code: None,
            reason: None,
            failure: None,
        }
    }

    fn closed(opened: bool, code: u16, reason: String) -> Self {
        Self {
            opened,
            shutdown: false,
            code: Some(code),
            reason: Some(reason),
            failure: None,
        }
    }

    fn failed(opened: bool, failure: Failure) -> Self {
        Self {
            opened,
            shutdown: false,
            code: if opened { Some(1006) } else { None },
            reason: None,
            failure: Some(failure),
        }
    }
}

fn failure_from_error(error: &tungstenite::Error) -> Failure {
    let detail = error.to_string();
    let (kind, http_status) = match error {
        tungstenite::Error::Io(io) => {
            let text = io.to_string().to_lowercase();
            let kind = match io.kind() {
                std::io::ErrorKind::ConnectionRefused => FailureKind::Refused,
                std::io::ErrorKind::TimedOut => FailureKind::Timeout,
                _ if text.contains("lookup")
                    || text.contains("resolve")
                    || text.contains("name or service")
                    || text.contains("no such host")
                    || text.contains("nodename") =>
                {
                    FailureKind::Dns
                }
                _ => FailureKind::Network,
            };
            (kind, None)
        }
        tungstenite::Error::Tls(_) => (FailureKind::Tls, None),
        tungstenite::Error::Http(response) => (FailureKind::Http, Some(response.status().as_u16())),
        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => {
            (FailureKind::Dropped, None)
        }
        tungstenite::Error::Protocol(_)
        | tungstenite::Error::Utf8(_)
        | tungstenite::Error::Capacity(_)
        | tungstenite::Error::HttpFormat(_) => (FailureKind::Protocol, None),
        _ => (FailureKind::Other, None),
    };
    Failure {
        kind,
        detail,
        http_status,
    }
}

async fn wait_shutdown(shutdown: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow_and_update() {
            return;
        }
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}

struct Runner {
    credentials: Credentials,
    options: ConnectOptions,
    emitter: Emitter,
    outgoing: mpsc::UnboundedReceiver<Outgoing>,
    shutdown: watch::Receiver<bool>,
}

impl Runner {
    async fn run(mut self) {
        let mut attempt = 0u32;
        let mut ever_opened = false;
        self.emitter.status(StatusEvent::new(LinkState::Connecting));
        loop {
            let end = self.session().await;
            if end.opened {
                ever_opened = true;
                attempt = 0;
            }
            if end.shutdown {
                let mut event = StatusEvent::new(LinkState::Closed);
                event.code = Some(1000);
                self.emitter.status(event);
                return;
            }
            let action = end.code.map(classify_close).unwrap_or(CloseAction::Retry);
            let may_retry =
                action != CloseAction::Stop && (ever_opened || self.options.retry_initial);
            let mut event = StatusEvent::new(if may_retry {
                LinkState::Reconnecting
            } else {
                LinkState::Closed
            });
            event.code = end.code;
            event.reason = end.reason.clone();
            event.will_reconnect = may_retry;
            if let Some(failure) = &end.failure {
                event.failure = Some(failure.kind);
                event.detail = Some(failure.detail.clone());
                event.http_status = failure.http_status;
            }
            if !may_retry {
                self.emitter.status(event);
                return;
            }
            attempt += 1;
            let mut delay = self.options.backoff.next_delay_ms(attempt);
            if let CloseAction::RetryAfter(minimum) = action {
                delay = delay.max(minimum);
            }
            event.attempt = attempt;
            event.delay_ms = Some(delay);
            self.emitter.status(event);
            let stop = tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(delay)) => false,
                _ = wait_shutdown(&mut self.shutdown) => true,
            };
            if stop {
                let mut closed = StatusEvent::new(LinkState::Closed);
                closed.code = Some(1000);
                self.emitter.status(closed);
                return;
            }
        }
    }

    fn request(&self) -> Result<tungstenite::handshake::client::Request, Failure> {
        let invalid = |detail: String| Failure {
            kind: FailureKind::Other,
            detail,
            http_status: None,
        };
        let mut request = self
            .credentials
            .url()
            .into_client_request()
            .map_err(|e| invalid(e.to_string()))?;
        let mut value = HeaderValue::from_str(&format!("Bearer {}", self.credentials.key()))
            .map_err(|_| invalid("the API key contains characters that cannot be sent".into()))?;
        value.set_sensitive(true);
        request.headers_mut().insert("Authorization", value);
        Ok(request)
    }

    async fn session(&mut self) -> SessionEnd {
        while self.outgoing.try_recv().is_ok() {}
        let request = match self.request() {
            Ok(request) => request,
            Err(failure) => return SessionEnd::failed(false, failure),
        };
        let connect = tokio::time::timeout(
            self.options.connect_timeout,
            tokio_tungstenite::connect_async(request),
        );
        let mut ws = tokio::select! {
            result = connect => match result {
                Ok(Ok((ws, _))) => ws,
                Ok(Err(error)) => return SessionEnd::failed(false, failure_from_error(&error)),
                Err(_) => {
                    return SessionEnd::failed(false, Failure {
                        kind: FailureKind::Timeout,
                        detail: "the server did not answer in time".into(),
                        http_status: None,
                    })
                }
            },
            _ = wait_shutdown(&mut self.shutdown) => return SessionEnd::shutdown(false),
        };

        let heartbeat = self.options.heartbeat;
        let mut opened = false;
        let mut last_activity = Instant::now();
        let mut ping = tokio::time::interval_at(
            Instant::now() + heartbeat.ping_interval,
            heartbeat.ping_interval,
        );
        let first_frame = tokio::time::sleep(self.options.connect_timeout);
        tokio::pin!(first_frame);

        loop {
            tokio::select! {
                biased;
                _ = wait_shutdown(&mut self.shutdown) => {
                    let _ = ws
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Normal,
                            reason: "".into(),
                        })))
                        .await;
                    return SessionEnd::shutdown(opened);
                }
                incoming = ws.next() => {
                    last_activity = Instant::now();
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            if !opened {
                                opened = true;
                                self.emitter.status(StatusEvent::new(LinkState::Open));
                            }
                            self.emitter.sink.text(text.to_string());
                        }
                        Some(Ok(Message::Binary(data))) => {
                            if !opened {
                                opened = true;
                                self.emitter.status(StatusEvent::new(LinkState::Open));
                            }
                            match framing::decode(&data) {
                                Ok(_) => self.emitter.sink.binary(data.to_vec()),
                                Err(error) => log::warn!("dropped malformed binary frame: {error}"),
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let (code, reason) = match frame {
                                Some(frame) => (u16::from(frame.code), frame.reason.to_string()),
                                None => (1005, String::new()),
                            };
                            return SessionEnd::closed(opened, code, reason);
                        }
                        Some(Ok(_)) => {}
                        Some(Err(error)) => {
                            return SessionEnd::failed(opened, failure_from_error(&error));
                        }
                        None => {
                            return SessionEnd::failed(opened, Failure {
                                kind: FailureKind::Dropped,
                                detail: "the connection was lost".into(),
                                http_status: None,
                            });
                        }
                    }
                }
                outgoing = self.outgoing.recv() => {
                    let message = match outgoing {
                        Some(Outgoing::Text(text)) => Message::text(text),
                        Some(Outgoing::Binary(data)) => Message::binary(data),
                        None => return SessionEnd::shutdown(opened),
                    };
                    if let Err(error) = ws.send(message).await {
                        return SessionEnd::failed(opened, failure_from_error(&error));
                    }
                }
                _ = ping.tick() => {
                    if last_activity.elapsed() > heartbeat.idle_timeout {
                        return SessionEnd::failed(opened, Failure {
                            kind: FailureKind::Timeout,
                            detail: "the server stopped responding".into(),
                            http_status: None,
                        });
                    }
                    if let Err(error) = ws.send(Message::Ping(Bytes::new())).await {
                        return SessionEnd::failed(opened, failure_from_error(&error));
                    }
                }
                _ = &mut first_frame, if !opened => {
                    return SessionEnd::failed(opened, Failure {
                        kind: FailureKind::Timeout,
                        detail: "the server accepted the connection but did not greet us".into(),
                        http_status: None,
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_are_normalised_to_the_socket_endpoint() {
        assert_eq!(
            normalize_url("http://localhost:3000").unwrap(),
            "ws://localhost:3000/ws"
        );
        assert_eq!(
            normalize_url("https://jarvis.example.com/").unwrap(),
            "wss://jarvis.example.com/ws"
        );
        assert_eq!(
            normalize_url("192.168.1.5:3000").unwrap(),
            "ws://192.168.1.5:3000/ws"
        );
        assert_eq!(
            normalize_url("ws://host:1/custom").unwrap(),
            "ws://host:1/custom"
        );
        assert_eq!(
            normalize_url("  wss://h.test/ws?x=1#y ").unwrap(),
            "wss://h.test/ws"
        );
        assert_eq!(
            normalize_url("http://user:pw@h.test").unwrap(),
            "ws://h.test/ws"
        );
    }

    #[test]
    fn bad_urls_are_rejected() {
        assert_eq!(normalize_url("  "), Err(ConnectError::EmptyUrl));
        assert!(matches!(
            normalize_url("ftp://h.test"),
            Err(ConnectError::UnsupportedScheme(_))
        ));
        assert!(matches!(
            normalize_url("http://"),
            Err(ConnectError::InvalidUrl(_))
        ));
    }

    #[test]
    fn credentials_require_a_key_and_never_print_it() {
        assert_eq!(
            Credentials::new("localhost:3000", "  ").unwrap_err(),
            ConnectError::MissingKey
        );
        let creds = Credentials::new("localhost:3000", " jvs_secret_value ").unwrap();
        assert_eq!(creds.key(), "jvs_secret_value");
        let printed = format!("{creds:?}");
        assert!(!printed.contains("jvs_secret_value"));
        assert!(printed.contains("redacted"));
    }

    #[test]
    fn status_events_serialise_with_camel_case_fields() {
        let mut event = StatusEvent::new(LinkState::Reconnecting);
        event.delay_ms = Some(500);
        event.will_reconnect = true;
        event.failure = Some(FailureKind::Refused);
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["state"], "reconnecting");
        assert_eq!(json["delayMs"], 500);
        assert_eq!(json["willReconnect"], true);
        assert_eq!(json["failure"], "refused");
    }
}
