use tauri::{Emitter, Manager};

mod attachments;
mod backoff;
mod briefing;
mod commands;
mod connection;
mod control;
mod desktop_commands;
mod exports;
mod fanout;
mod framing;
mod hotkey;
mod input;
mod keychain;
mod overlay;
mod pc;
mod plugins;
mod presence;
mod service;
mod settings;
mod shell;
mod state;
mod store;
mod tray;
mod updater;
mod voice;
mod widgets;
mod widgets_commands;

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
    let voice = voice::runtime::VoiceService::start(&handle);
    let emitter = handle.clone();
    let summon_voice = voice.clone();
    let shared = input::Shared::new(
        chord,
        std::sync::Arc::new(move |event| {
            log::debug!("summon shortcut {event:?}");
            let _ = emitter.emit("jarvis://hotkey", event);
            summon_voice.on_summon(event);
        }),
    );
    app.manage(service::HotkeyService::new(shared));
    let control_dir = handle
        .path()
        .app_data_dir()
        .map(|dir| dir.join("control"))
        .unwrap_or_else(|_| std::env::temp_dir().join("jarvis-control"));
    control::kill::global().attach(&control_dir);
    #[cfg(target_os = "linux")]
    {
        pc::files::attach(control_dir.clone());
        let mut guarded = vec![control_dir.clone()];
        for dir in [handle.path().app_data_dir(), handle.path().app_config_dir()]
            .into_iter()
            .flatten()
        {
            guarded.push(dir);
        }
        pc::paths::set_extra(guarded);
        pc::screen::set_dir(
            handle
                .path()
                .app_data_dir()
                .map(|dir| dir.join("screen"))
                .unwrap_or_else(|_| std::env::temp_dir().join("jarvis-screen")),
        );
    }
    app.manage(control::ControlState::new(control_dir));
    #[cfg(target_os = "linux")]
    {
        let sink_app = handle.clone();
        pc::actions::set_sink(Box::new(move |event| {
            if let Some(state) = sink_app.try_state::<control::ControlState>() {
                let what = event["event"].as_str().unwrap_or("closed");
                let chosen = event["action"].as_str().unwrap_or("-");
                state.note(
                    "pc_notify_action",
                    control::audit::summarize_args(&event),
                    format!("{what} action={chosen}"),
                );
            }
            let _ = sink_app.emit("jarvis://pc-notification-action", event);
        }));
    }
    let kill_chord = hotkey::Chord::parse(&saved.kill_hotkey)
        .or_else(|_| hotkey::Chord::parse(control::DEFAULT_KILL_ACCELERATOR))?;
    let kill_app = handle.clone();
    let kill_shared = input::Shared::new(
        kill_chord,
        std::sync::Arc::new(move |event| {
            if event.phase == hotkey::Phase::Down {
                control::pull(&kill_app, "hotkey");
            }
        }),
    );
    app.manage(control::commands::ControlHotkey(
        service::HotkeyService::new(kill_shared),
    ));
    let talk_voice = voice.clone();
    let talk_chord = hotkey::Chord::parse(voice::runtime::PLACEHOLDER_TALK)?;
    let talk_shared = input::Shared::new(
        talk_chord,
        std::sync::Arc::new(move |event| talk_voice.on_talk(event)),
    );
    app.manage(voice::runtime::TalkService(service::HotkeyService::new(
        talk_shared,
    )));
    app.manage(overlay::OverlayState::with_positions(
        settings::load_positions(&handle),
    ));
    app.manage(widgets::WidgetState::new(widgets::load_positions(&handle)));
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
    let launch = widgets::launch_settings(widgets::load(&handle));
    if launch != widgets::load(&handle) {
        widgets::save(&handle, &launch);
    }
    tray::sync_widgets(&handle, &launch);
    widgets::apply(&handle);
    app.manage(briefing::service::BriefingService::start(&handle));
    presence::start(&handle);
    let kill_status = app
        .state::<control::commands::ControlHotkey>()
        .0
        .start(&handle);
    log::info!(
        "kill shortcut {} via {:?} (registered: {}, device control {})",
        kill_status.accelerator,
        kill_status.backend,
        kill_status.registered,
        if control::kill::global().is_killed() {
            "stopped"
        } else {
            "on"
        }
    );
    let status = app.state::<service::HotkeyService>().start(&handle);
    if let Some(accelerator) = voice.settings().talk_shortcut {
        match hotkey::Chord::parse(&accelerator) {
            Ok(chord) => {
                let talk = app.state::<voice::runtime::TalkService>();
                let result = talk.0.start_with(&handle, chord);
                if result.registered {
                    voice.mark_talk_started();
                } else {
                    log::warn!("talk shortcut not registered: {:?}", result.message);
                }
            }
            Err(error) => log::warn!("ignoring the saved talk shortcut: {error}"),
        }
    }
    app.manage(voice);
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
        (widgets::LABEL, tauri::WindowEvent::Moved(_)) => widgets::on_moved(app),
        (widgets::LABEL, tauri::WindowEvent::Destroyed) => widgets::on_destroyed(app),
        _ => {}
    }
}

pub fn prepare() {
    voice::gpu::boot();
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
            desktop_commands::tray_set_autonomy,
            desktop_commands::tray_set_alerts,
            control::commands::control_status,
            control::commands::control_kill,
            control::commands::control_resume,
            control::commands::control_set_device,
            control::commands::control_audit_recent,
            control::commands::control_audit_pending,
            control::commands::control_audit_ack,
            control::commands::control_hotkey_status,
            control::commands::control_hotkey_set,
            control::commands::control_hotkey_reset,
            pc::commands::pc_capabilities,
            pc::commands::pc_execute,
            pc::commands::pc_screen_status,
            pc::commands::pc_screen_config_set,
            pc::commands::pc_screen_consent,
            pc::commands::pc_screen_forget,
            updater::updater_status,
            updater::updater_check,
            updater::updater_install,
            widgets_commands::widgets_get,
            widgets_commands::widgets_set,
            widgets_commands::widgets_resize,
            widgets_commands::widgets_monitors,
            widgets_commands::widgets_feed_set,
            widgets_commands::widgets_feed_get,
            briefing::commands::briefing_settings_get,
            briefing::commands::briefing_settings_set,
            briefing::commands::briefing_ready,
            briefing::commands::briefing_quiet_now,
            briefing::commands::briefing_now,
            briefing::commands::briefing_publish,
            briefing::commands::briefing_current,
            briefing::commands::briefing_dismiss,
            briefing::commands::briefing_snooze,
            voice::commands::voice_state,
            voice::commands::voice_settings_get,
            voice::commands::voice_settings_set,
            voice::commands::voice_devices,
            voice::commands::voice_models,
            voice::commands::voice_model_download,
            voice::commands::voice_model_cancel,
            voice::commands::voice_model_remove,
            voice::commands::voice_gpu_status,
            voice::commands::voice_restart,
            voice::commands::voice_wake_supports,
            voice::commands::voice_meter,
            voice::commands::voice_wake_test,
            voice::commands::voice_turn_origin,
            voice::commands::voice_listen,
            voice::commands::voice_finish,
            voice::commands::voice_presence,
            desktop_commands::overlay_visible,
            voice::commands::voice_test_listen,
            voice::commands::voice_speak,
            voice::commands::voice_speak_more,
            voice::commands::voice_reply_expects,
            voice::commands::voice_stop_speaking,
            voice::commands::voice_cancel,
            voice::commands::voice_pause,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start the Jarvis desktop app");
}
