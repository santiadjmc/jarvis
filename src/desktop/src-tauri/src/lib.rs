use tauri::{Emitter, Manager};

mod attachments;
mod backoff;
mod commands;
mod connection;
mod desktop_commands;
mod exports;
mod fanout;
mod framing;
mod hotkey;
mod input;
mod keychain;
mod overlay;
mod plugins;
mod service;
mod settings;
mod shell;
mod state;
mod store;
mod tray;

pub use attachments::{
    build_client, download, encode_name, http_base, upload, valid_ref, AttachmentError, Uploaded,
};
pub use backoff::{classify_close, Backoff, CloseAction};
pub use connection::{
    normalize_url, spawn, ConnectError, ConnectOptions, ConnectionHandle, Credentials, EventSink,
    FailureKind, Heartbeat, LinkState, SendError, StatusEvent,
};
pub use fanout::Fanout;
pub use framing::{peek_request_id, AudioFrame, FramingError};
pub use keychain::{Keychain, KeychainError, SecretBackend};

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let saved = settings::load(&handle);
    let chord = hotkey::Chord::parse(&saved.hotkey)
        .or_else(|_| hotkey::Chord::parse(hotkey::DEFAULT_ACCELERATOR))?;
    let emitter = handle.clone();
    let shared = input::Shared::new(
        chord,
        std::sync::Arc::new(move |event| {
            log::debug!("summon shortcut {event:?}");
            if event.phase == hotkey::Phase::Down {
                overlay::toggle(&emitter);
            }
            let _ = emitter.emit("jarvis://hotkey", event);
        }),
    );
    app.manage(service::HotkeyService::new(shared));
    app.manage(overlay::OverlayState::with_positions(
        settings::load_positions(&handle),
    ));
    app.manage(tray::TrayHandles::new());
    app.manage(shell::ShellState::default());

    if let Err(error) = overlay::create(&handle) {
        log::warn!("could not create the overlay window: {error}");
    }
    if tray::host_available() {
        if let Err(error) = tray::build(&handle) {
            log::warn!("could not create the tray icon: {error}");
        }
    } else {
        log::info!("no system tray is available on this desktop");
    }
    let status = app.state::<service::HotkeyService>().start(&handle);
    log::info!(
        "summon shortcut {} via {:?} (registered: {})",
        status.accelerator,
        status.backend,
        status.registered
    );

    let tray_ok = app.state::<tray::TrayHandles>().available();
    if settings::starts_hidden(&saved, tray_ok) {
        if let Some(window) = app.get_webview_window(shell::MAIN) {
            let _ = window.hide();
        }
    } else {
        shell::show_main(&handle, None);
    }
    Ok(())
}

fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let app = window.app_handle();
    match (window.label(), event) {
        (shell::MAIN, tauri::WindowEvent::CloseRequested { api, .. }) => {
            let shell_state = app.state::<shell::ShellState>();
            let tray_ok = app.state::<tray::TrayHandles>().available();
            match settings::close_action(&settings::load(app), tray_ok, shell_state.is_quitting()) {
                settings::CloseAction::HideToTray => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                settings::CloseAction::Quit => shell::quit(app),
            }
        }
        (overlay::LABEL, tauri::WindowEvent::CloseRequested { api, .. }) => {
            api.prevent_close();
            overlay::hide(app);
        }
        (overlay::LABEL, tauri::WindowEvent::Focused(false)) => overlay::on_blur(app),
        _ => {}
    }
}

pub fn run() {
    let builder = plugins::register(tauri::Builder::default());
    builder
        .manage(state::AppState::new())
        .setup(setup)
        .on_window_event(on_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::connection_stored,
            commands::connection_connect,
            commands::connection_attach,
            commands::connection_active,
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
            desktop_commands::desktop_info,
            desktop_commands::desktop_settings_set,
            desktop_commands::autostart_set,
            desktop_commands::hotkey_status,
            desktop_commands::hotkey_validate,
            desktop_commands::hotkey_set,
            desktop_commands::hotkey_reset,
            desktop_commands::overlay_show,
            desktop_commands::overlay_hide,
            desktop_commands::overlay_toggle,
            desktop_commands::window_show_main,
            desktop_commands::tray_set_state,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start the Jarvis desktop app");
}
