use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use jarvis_desktop_lib::{
    spawn, Backoff, ConnectOptions, Credentials, EventSink, FailureKind, Heartbeat, LinkState,
    SendError, StatusEvent,
};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const KEY: &str = "jvs_test_key/with+odd=chars";
const ID: &str = "3f2b8c1e-9a47-4d65-b1e0-5c7a2d9f4e10";
const CONNECTED: &str =
    r#"{"type":"connected","clientId":"c1","deviceId":null,"serverTime":1,"features":["chat"]}"#;

#[derive(Debug, Clone, PartialEq)]
enum Recorded {
    Status(StatusEvent),
    Text(String),
    Binary(Vec<u8>),
}

#[derive(Default, Clone)]
struct TestSink {
    events: Arc<Mutex<Vec<Recorded>>>,
}

impl EventSink for TestSink {
    fn status(&self, event: StatusEvent) {
        self.events.lock().unwrap().push(Recorded::Status(event));
    }

    fn text(&self, data: String) {
        self.events.lock().unwrap().push(Recorded::Text(data));
    }

    fn binary(&self, data: Vec<u8>) {
        self.events.lock().unwrap().push(Recorded::Binary(data));
    }
}

impl TestSink {
    fn snapshot(&self) -> Vec<Recorded> {
        self.events.lock().unwrap().clone()
    }

    fn statuses(&self) -> Vec<StatusEvent> {
        self.snapshot()
            .into_iter()
            .filter_map(|event| match event {
                Recorded::Status(status) => Some(status),
                _ => None,
            })
            .collect()
    }

    async fn wait_for(&self, what: &str, check: impl Fn(&[Recorded]) -> bool) {
        for _ in 0..400 {
            if check(&self.snapshot()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}; saw {:?}", self.snapshot());
    }

    async fn wait_state(&self, state: LinkState) {
        self.wait_for(&format!("{state:?}"), |events| {
            events
                .iter()
                .any(|e| matches!(e, Recorded::Status(s) if s.state == state))
        })
        .await;
    }
}

fn fast_options() -> ConnectOptions {
    ConnectOptions {
        retry_initial: false,
        backoff: Backoff {
            initial_ms: 20,
            max_ms: 40,
            factor: 2.0,
            jitter: 0.0,
        },
        heartbeat: Heartbeat {
            ping_interval: Duration::from_secs(30),
            idle_timeout: Duration::from_secs(60),
        },
        connect_timeout: Duration::from_secs(2),
    }
}

#[derive(Clone, Default)]
struct Seen {
    authorization: Arc<Mutex<Vec<String>>>,
    uris: Arc<Mutex<Vec<String>>>,
    protocols: Arc<Mutex<Vec<Option<String>>>>,
}

async fn accept(stream: TcpStream, seen: &Seen) -> WebSocketStream<TcpStream> {
    let seen = seen.clone();
    let callback =
        move |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
            let header = request
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            seen.authorization.lock().unwrap().push(header);
            seen.uris.lock().unwrap().push(request.uri().to_string());
            seen.protocols.lock().unwrap().push(
                request
                    .headers()
                    .get("sec-websocket-protocol")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string),
            );
            Ok(response)
        };
    tokio_tungstenite::accept_hdr_async(stream, callback)
        .await
        .unwrap()
}

async fn listener() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (listener, url)
}

fn credentials(url: &str) -> Credentials {
    Credentials::new(url, KEY).unwrap()
}

fn close_message(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame {
        code: CloseCode::from(code),
        reason: reason.to_string().into(),
    }))
}

#[tokio::test]
async fn authenticates_with_a_bearer_header_and_relays_text_and_binary() {
    let (listener, url) = listener().await;
    let seen = Seen::default();
    let server_seen = seen.clone();
    let received: Arc<Mutex<Vec<Message>>> = Arc::default();
    let server_received = received.clone();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept(stream, &server_seen).await;
        ws.send(Message::text(CONNECTED)).await.unwrap();
        let valid = jarvis_frame(1, &[1, 2, 3]);
        ws.send(Message::binary(valid)).await.unwrap();
        ws.send(Message::binary(vec![1, 2, 3])).await.unwrap();
        ws.send(Message::text("after")).await.unwrap();
        while let Some(Ok(message)) = ws.next().await {
            if matches!(message, Message::Text(_) | Message::Binary(_)) {
                server_received.lock().unwrap().push(message);
            }
        }
    });

    let sink = TestSink::default();
    let handle = spawn(credentials(&url), fast_options(), Arc::new(sink.clone()));
    sink.wait_for("greeting and relays", |events| {
        events
            .iter()
            .any(|e| matches!(e, Recorded::Text(t) if t == "after"))
    })
    .await;

    let events = sink.snapshot();
    assert!(matches!(&events[0], Recorded::Status(s) if s.state == LinkState::Connecting));
    assert!(matches!(&events[1], Recorded::Status(s) if s.state == LinkState::Open));
    assert!(matches!(&events[2], Recorded::Text(t) if t == CONNECTED));
    assert_eq!(events[3], Recorded::Binary(jarvis_frame(1, &[1, 2, 3])));
    assert!(matches!(&events[4], Recorded::Text(t) if t == "after"));
    assert_eq!(events.len(), 5);

    assert_eq!(
        seen.authorization.lock().unwrap().as_slice(),
        [format!("Bearer {KEY}")]
    );
    let uri = seen.uris.lock().unwrap()[0].clone();
    assert_eq!(uri, "/ws");
    assert!(!uri.contains("key"));
    assert_eq!(seen.protocols.lock().unwrap()[0], None);

    handle.send_text("{\"type\":\"ping\"}".into()).unwrap();
    handle.send_audio(ID, 5, &[9, 9]).unwrap();
    for _ in 0..200 {
        if received.lock().unwrap().len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let got = received.lock().unwrap().clone();
    assert_eq!(got[0], Message::text("{\"type\":\"ping\"}"));
    assert_eq!(got[1], Message::binary(jarvis_frame(5, &[9, 9])));
    assert_eq!(handle.status().state, LinkState::Open);

    handle.close();
    sink.wait_state(LinkState::Closed).await;
    assert_eq!(handle.send_text("late".into()), Err(SendError::Closed));
}

fn jarvis_frame(seq: u32, payload: &[u8]) -> Vec<u8> {
    let id: Vec<u8> = (0..16)
        .map(|i| u8::from_str_radix(&ID.replace('-', "")[i * 2..i * 2 + 2], 16).unwrap())
        .collect();
    let mut out = vec![1u8];
    out.extend(id);
    out.extend(seq.to_be_bytes());
    out.extend(payload);
    out
}

#[tokio::test]
async fn sending_before_the_socket_is_open_is_rejected() {
    let (listener, url) = listener().await;
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let _ws = accept(stream, &Seen::default()).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let sink = TestSink::default();
    let handle = spawn(credentials(&url), fast_options(), Arc::new(sink.clone()));
    assert_eq!(handle.send_text("x".into()), Err(SendError::NotConnected));
    assert!(matches!(
        handle.send_audio("bad", 0, &[]),
        Err(SendError::NotConnected) | Err(SendError::Framing(_))
    ));
}

#[tokio::test]
async fn a_rejected_key_closes_once_without_retrying() {
    let (listener, url) = listener().await;
    let accepts = Arc::new(Mutex::new(0u32));
    let counter = accepts.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            *counter.lock().unwrap() += 1;
            let mut ws = accept(stream, &Seen::default()).await;
            ws.send(close_message(4003, "Invalid API key"))
                .await
                .unwrap();
            let _ = ws.next().await;
        }
    });
    let sink = TestSink::default();
    let mut options = fast_options();
    options.retry_initial = true;
    let _handle = spawn(credentials(&url), options, Arc::new(sink.clone()));
    sink.wait_state(LinkState::Closed).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let last = sink.statuses().pop().unwrap();
    assert_eq!(last.state, LinkState::Closed);
    assert_eq!(last.code, Some(4003));
    assert_eq!(last.reason.as_deref(), Some("Invalid API key"));
    assert!(!last.will_reconnect);
    assert_eq!(*accepts.lock().unwrap(), 1);
    assert!(sink
        .statuses()
        .iter()
        .all(|s| s.state != LinkState::Reconnecting));
}

#[tokio::test]
async fn lockout_on_the_first_attempt_stops_unless_retrying_is_requested() {
    let (listener, url) = listener().await;
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept(stream, &Seen::default()).await;
            ws.send(close_message(4002, "Too many failed attempts, slow down"))
                .await
                .unwrap();
            let _ = ws.next().await;
        }
    });
    let sink = TestSink::default();
    let _handle = spawn(credentials(&url), fast_options(), Arc::new(sink.clone()));
    sink.wait_state(LinkState::Closed).await;
    assert_eq!(sink.statuses().last().unwrap().code, Some(4002));

    let patient = TestSink::default();
    let mut options = fast_options();
    options.retry_initial = true;
    let handle = spawn(credentials(&url), options, Arc::new(patient.clone()));
    patient.wait_state(LinkState::Reconnecting).await;
    let waiting = patient
        .statuses()
        .into_iter()
        .find(|s| s.state == LinkState::Reconnecting)
        .unwrap();
    assert_eq!(waiting.code, Some(4002));
    assert!(waiting.delay_ms.unwrap() >= 60_000);
    assert!(waiting.will_reconnect);
    drop(handle);
}

#[tokio::test]
async fn reconnects_with_backoff_after_an_established_connection_drops() {
    let (listener, url) = listener().await;
    let sessions = Arc::new(Mutex::new(0u32));
    let counter = sessions.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let n = {
                let mut guard = counter.lock().unwrap();
                *guard += 1;
                *guard
            };
            let mut ws = accept(stream, &Seen::default()).await;
            ws.send(Message::text(CONNECTED)).await.unwrap();
            if n == 1 {
                drop(ws);
            } else {
                while ws.next().await.is_some() {}
            }
        }
    });
    let sink = TestSink::default();
    let handle = spawn(credentials(&url), fast_options(), Arc::new(sink.clone()));
    sink.wait_for("a second open", |events| {
        events
            .iter()
            .filter(|e| matches!(e, Recorded::Status(s) if s.state == LinkState::Open))
            .count()
            == 2
    })
    .await;
    let statuses = sink.statuses();
    let reconnecting = statuses
        .iter()
        .find(|s| s.state == LinkState::Reconnecting)
        .unwrap();
    assert_eq!(reconnecting.attempt, 1);
    assert_eq!(reconnecting.delay_ms, Some(20));
    assert!(reconnecting.will_reconnect);
    assert_eq!(reconnecting.code, Some(1006));
    let texts = sink
        .snapshot()
        .into_iter()
        .filter(|e| matches!(e, Recorded::Text(_)))
        .count();
    assert_eq!(texts, 2);
    assert_eq!(handle.status().state, LinkState::Open);
    assert_eq!(handle.status().attempt, 0);
}

#[tokio::test]
async fn an_unreachable_server_fails_fast_or_keeps_retrying_by_request() {
    let (listener, url) = listener().await;
    drop(listener);

    let once = TestSink::default();
    let _handle = spawn(credentials(&url), fast_options(), Arc::new(once.clone()));
    once.wait_state(LinkState::Closed).await;
    let last = once.statuses().pop().unwrap();
    assert_eq!(last.failure, Some(FailureKind::Refused));
    assert!(!last.will_reconnect);
    assert_eq!(last.code, None);

    let persistent = TestSink::default();
    let mut options = fast_options();
    options.retry_initial = true;
    let handle = spawn(credentials(&url), options, Arc::new(persistent.clone()));
    persistent
        .wait_for("three attempts", |events| {
            events
                .iter()
                .filter(|e| matches!(e, Recorded::Status(s) if s.state == LinkState::Reconnecting))
                .count()
                >= 3
        })
        .await;
    let delays: Vec<u64> = persistent
        .statuses()
        .iter()
        .filter(|s| s.state == LinkState::Reconnecting)
        .take(3)
        .map(|s| s.delay_ms.unwrap())
        .collect();
    assert_eq!(delays, vec![20, 40, 40]);
    handle.close();
    persistent.wait_state(LinkState::Closed).await;
}

#[tokio::test]
async fn a_silent_server_is_detected_by_the_heartbeat() {
    let (listener, url) = listener().await;
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut ws = accept(stream, &Seen::default()).await;
                ws.send(Message::text(CONNECTED)).await.unwrap();
                tokio::time::sleep(Duration::from_secs(30)).await;
                drop(ws);
            });
        }
    });
    let sink = TestSink::default();
    let mut options = fast_options();
    options.heartbeat = Heartbeat {
        ping_interval: Duration::from_millis(40),
        idle_timeout: Duration::from_millis(120),
    };
    let handle = spawn(credentials(&url), options, Arc::new(sink.clone()));
    sink.wait_state(LinkState::Reconnecting).await;
    let event = sink
        .statuses()
        .into_iter()
        .find(|s| s.state == LinkState::Reconnecting)
        .unwrap();
    assert_eq!(event.failure, Some(FailureKind::Timeout));
    assert_eq!(event.code, Some(1006));
    drop(handle);
}

#[tokio::test]
async fn the_client_sends_heartbeat_pings() {
    let (listener, url) = listener().await;
    let pings = Arc::new(Mutex::new(0u32));
    let counter = pings.clone();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept(stream, &Seen::default()).await;
        ws.send(Message::text(CONNECTED)).await.unwrap();
        while let Some(Ok(message)) = ws.next().await {
            if matches!(message, Message::Ping(_)) {
                *counter.lock().unwrap() += 1;
            }
        }
    });
    let sink = TestSink::default();
    let mut options = fast_options();
    options.heartbeat = Heartbeat {
        ping_interval: Duration::from_millis(30),
        idle_timeout: Duration::from_secs(5),
    };
    let _handle = spawn(credentials(&url), options, Arc::new(sink));
    for _ in 0..200 {
        if *pings.lock().unwrap() >= 2 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no heartbeat pings arrived");
}
