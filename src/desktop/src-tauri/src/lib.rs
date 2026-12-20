mod backoff;
mod connection;
mod framing;

pub use backoff::{classify_close, Backoff, CloseAction};
pub use connection::{
    normalize_url, spawn, ConnectError, ConnectOptions, ConnectionHandle, Credentials, EventSink,
    FailureKind, Heartbeat, LinkState, SendError, StatusEvent,
};
pub use framing::{peek_request_id, AudioFrame, FramingError};

pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("failed to start the Jarvis desktop app");
}
