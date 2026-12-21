mod attachments;
mod backoff;
mod commands;
mod connection;
mod exports;
mod framing;
mod keychain;
mod plugins;
mod state;
mod store;

pub use attachments::{
    build_client, download, encode_name, http_base, upload, valid_ref, AttachmentError, Uploaded,
};
pub use backoff::{classify_close, Backoff, CloseAction};
pub use connection::{
    normalize_url, spawn, ConnectError, ConnectOptions, ConnectionHandle, Credentials, EventSink,
    FailureKind, Heartbeat, LinkState, SendError, StatusEvent,
};
pub use framing::{peek_request_id, AudioFrame, FramingError};
pub use keychain::{Keychain, KeychainError, SecretBackend};

pub fn run() {
    let builder = plugins::register(tauri::Builder::default());
    builder
        .manage(state::AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::connection_stored,
            commands::connection_connect,
            commands::connection_persist,
            commands::connection_forget,
            commands::connection_disconnect,
            commands::connection_status,
            commands::connection_send_text,
            commands::connection_send_binary,
            commands::connection_send_audio,
            commands::attachment_upload,
            commands::attachment_fetch,
            commands::export_save,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start the Jarvis desktop app");
}
