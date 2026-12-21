use std::sync::Arc;

use serde::Serialize;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::attachments::{self, AttachmentError, Uploaded};
use crate::connection::{
    self, ConnectError, ConnectOptions, Credentials, EventSink, LinkState, SendError, StatusEvent,
};
use crate::exports;
use crate::keychain::KeychainError;
use crate::state::AppState;
use crate::store;

#[derive(Debug, Serialize)]
pub struct CommandError {
    code: String,
    message: String,
}

impl CommandError {
    pub(crate) fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl From<AttachmentError> for CommandError {
    fn from(error: AttachmentError) -> Self {
        Self::new(error.code(), error.to_string())
    }
}

impl From<ConnectError> for CommandError {
    fn from(error: ConnectError) -> Self {
        let code = match error {
            ConnectError::MissingKey => "missing_key",
            _ => "invalid_url",
        };
        Self::new(code, error.to_string())
    }
}

impl From<SendError> for CommandError {
    fn from(error: SendError) -> Self {
        let code = match error {
            SendError::NotConnected | SendError::Closed => "not_connected",
            SendError::Framing(_) => "invalid_frame",
        };
        Self::new(code, error.to_string())
    }
}

impl From<KeychainError> for CommandError {
    fn from(error: KeychainError) -> Self {
        let code = match error {
            KeychainError::Unavailable(_) => "keychain_unavailable",
            KeychainError::Failed(_) => "keychain_failed",
        };
        Self::new(code, error.to_string())
    }
}

impl From<tauri_plugin_store::Error> for CommandError {
    fn from(error: tauri_plugin_store::Error) -> Self {
        Self::new("store_failed", error.to_string())
    }
}

pub const CONNECTION_STARTED: &str = "jarvis://connection-started";

type CommandResult<T> = Result<T, CommandError>;

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum BridgeEvent<'a> {
    Status(&'a StatusEvent),
    Text { data: &'a str },
}

struct ChannelSink {
    channel: Channel<InvokeResponseBody>,
}

impl ChannelSink {
    fn emit(&self, event: &BridgeEvent<'_>) {
        match serde_json::to_string(event) {
            Ok(json) => {
                let _ = self.channel.send(InvokeResponseBody::Json(json));
            }
            Err(error) => log::warn!("could not serialise a bridge event: {error}"),
        }
    }
}

impl EventSink for ChannelSink {
    fn status(&self, event: StatusEvent) {
        self.emit(&BridgeEvent::Status(&event));
    }

    fn text(&self, data: String) {
        self.emit(&BridgeEvent::Text { data: &data });
    }

    fn binary(&self, data: Vec<u8>) {
        let _ = self.channel.send(InvokeResponseBody::Raw(data));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    platform: &'static str,
    version: &'static str,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        platform: std::env::consts::OS,
        version: env!("CARGO_PKG_VERSION"),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredConnection {
    url: Option<String>,
    has_key: bool,
    keychain_error: Option<String>,
}

#[tauri::command]
pub fn connection_stored(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<StoredConnection> {
    let url = store::load_server_url(&app)?;
    let (has_key, keychain_error) = if url.is_some() {
        match state.keychain.load_key() {
            Ok(key) => (key.is_some(), None),
            Err(error) => (false, Some(error.to_string())),
        }
    } else {
        (false, None)
    };
    Ok(StoredConnection {
        url,
        has_key,
        keychain_error,
    })
}

#[tauri::command]
pub async fn connection_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    on_event: Channel<InvokeResponseBody>,
    url: Option<String>,
    key: Option<String>,
    retry_initial: bool,
) -> CommandResult<()> {
    let credentials = match (url, key) {
        (Some(url), Some(key)) => Credentials::new(&url, &key)?,
        _ => {
            let url = store::load_server_url(&app)?
                .ok_or_else(|| CommandError::new("no_credentials", "no server is saved yet"))?;
            let key = state
                .keychain
                .load_key()?
                .ok_or_else(|| CommandError::new("no_credentials", "no key is saved yet"))?;
            Credentials::new(&url, &key)?
        }
    };
    let options = ConnectOptions {
        retry_initial,
        ..ConnectOptions::default()
    };
    let sink = state
        .fanout
        .begin(Arc::new(ChannelSink { channel: on_event }));
    let handle = connection::spawn(credentials, options, sink);
    let previous = state
        .connection
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(handle);
    drop(previous);
    let _ = app.emit(CONNECTION_STARTED, ());
    Ok(())
}

#[tauri::command]
pub fn connection_attach(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    on_event: Channel<InvokeResponseBody>,
) {
    state
        .fanout
        .attach(window.label(), Arc::new(ChannelSink { channel: on_event }));
}

#[tauri::command]
pub fn connection_active(state: State<'_, AppState>) -> StoredConnection {
    let url = state
        .connection
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|handle| handle.credentials().url().to_string());
    StoredConnection {
        has_key: url.is_some(),
        url,
        keychain_error: None,
    }
}

#[tauri::command]
pub fn connection_persist(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    let credentials = {
        let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .map(|handle| handle.credentials().clone())
            .ok_or_else(|| CommandError::new("not_connected", "there is no active connection"))?
    };
    state.keychain.save_key(credentials.key())?;
    store::save_server_url(&app, credentials.url())?;
    Ok(())
}

#[tauri::command]
pub fn connection_forget(app: AppHandle, state: State<'_, AppState>) -> CommandResult<()> {
    let previous = state
        .connection
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    drop(previous);
    let keychain = state.keychain.clear_key();
    store::clear_server_url(&app)?;
    keychain?;
    Ok(())
}

#[tauri::command]
pub fn connection_disconnect(state: State<'_, AppState>) {
    let previous = state
        .connection
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(handle) = previous {
        handle.close();
    }
}

#[tauri::command]
pub fn connection_status(state: State<'_, AppState>) -> StatusEvent {
    let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(handle) => handle.status(),
        None => StatusEvent::new(LinkState::Idle),
    }
}

fn with_handle<T>(
    state: &State<'_, AppState>,
    action: impl FnOnce(&connection::ConnectionHandle) -> Result<T, SendError>,
) -> CommandResult<T> {
    let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
    let handle = guard.as_ref().ok_or(SendError::NotConnected)?;
    Ok(action(handle)?)
}

#[tauri::command]
pub fn connection_send_text(state: State<'_, AppState>, text: String) -> CommandResult<()> {
    with_handle(&state, |handle| handle.send_text(text))
}

fn raw_body(request: &Request<'_>) -> CommandResult<Vec<u8>> {
    match request.body() {
        InvokeBody::Raw(bytes) => Ok(bytes.clone()),
        InvokeBody::Json(_) => Err(CommandError::new(
            "invalid_frame",
            "expected a raw binary body",
        )),
    }
}

#[tauri::command]
pub fn connection_send_binary(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> CommandResult<()> {
    let bytes = raw_body(&request)?;
    with_handle(&state, |handle| handle.send_binary(bytes))
}

#[tauri::command]
pub fn connection_send_audio(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> CommandResult<()> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let request_id = header("x-request-id")
        .ok_or_else(|| CommandError::new("invalid_frame", "missing x-request-id"))?;
    let seq = header("x-seq")
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or_else(|| CommandError::new("invalid_frame", "missing or invalid x-seq"))?;
    let payload = raw_body(&request)?;
    with_handle(&state, |handle| {
        handle.send_audio(&request_id, seq, &payload)
    })
}

fn active_credentials(state: &State<'_, AppState>) -> CommandResult<Credentials> {
    let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .as_ref()
        .map(|handle| handle.credentials().clone())
        .ok_or_else(|| CommandError::new("not_connected", SendError::NotConnected.to_string()))
}

#[tauri::command]
pub async fn attachment_upload(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> CommandResult<Uploaded> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    };
    let name = header("x-file-name")
        .map(|raw| decode_name(&raw))
        .unwrap_or_default();
    let mime = header("x-file-mime").unwrap_or_default();
    let body = raw_body(&request)?;
    let credentials = active_credentials(&state)?;
    let uploaded = attachments::upload(&state.http, &credentials, &name, &mime, body).await?;
    Ok(uploaded)
}

#[tauri::command]
pub async fn attachment_fetch(
    state: State<'_, AppState>,
    reference: String,
) -> CommandResult<tauri::ipc::Response> {
    let credentials = active_credentials(&state)?;
    let bytes = attachments::download(&state.http, &credentials, &reference).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

fn decode_name(raw: &str) -> String {
    url::form_urlencoded::parse(format!("n={}", raw.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, value)| value.into_owned())
        .unwrap_or_default()
}

#[tauri::command]
pub fn export_save(app: AppHandle, request: Request<'_>) -> CommandResult<String> {
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|value| value.to_str().ok())
        .map(decode_name)
        .unwrap_or_default();
    let body = raw_body(&request)?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .or_else(|_| app.path().app_data_dir())
        .map_err(|error| CommandError::new("export_failed", error.to_string()))?;
    let path = exports::write_export(&dir, &name, &body)
        .map_err(|error| CommandError::new("export_failed", error.to_string()))?;
    Ok(path.display().to_string())
}
