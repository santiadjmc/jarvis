use tauri::{Manager, Wry};
use tauri_plugin_log::{Target, TargetKind};

pub fn register(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    let builder = single_instance(builder);
    let builder = updater(builder);
    builder
        .plugin(logging())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(window_state())
        .plugin(autostart())
        .plugin(global_shortcut())
}

fn window_state() -> tauri::plugin::TauriPlugin<Wry> {
    use tauri_plugin_window_state::StateFlags;
    tauri_plugin_window_state::Builder::default()
        .with_denylist(&["overlay", "widgets"])
        .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
        .build()
}

fn autostart() -> tauri::plugin::TauriPlugin<Wry> {
    tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        None::<Vec<&'static str>>,
    )
}

fn global_shortcut() -> tauri::plugin::TauriPlugin<Wry> {
    use tauri_plugin_global_shortcut::ShortcutState;
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            let pressed = event.state() == ShortcutState::Pressed;
            if let Some(talk) = app.try_state::<crate::voice::runtime::TalkService>() {
                if talk.0.owns(shortcut) {
                    talk.0.plugin_event(pressed);
                    return;
                }
            }
            if let Some(kill) = app.try_state::<crate::control::commands::ControlHotkey>() {
                if kill.0.owns(shortcut) {
                    kill.0.plugin_event(pressed);
                    return;
                }
            }
            if let Some(service) = app.try_state::<crate::service::HotkeyService>() {
                service.plugin_event(pressed);
            }
        })
        .build()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn single_instance(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn single_instance(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

fn logging() -> tauri::plugin::TauriPlugin<Wry> {
    let level = if cfg!(debug_assertions) {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    };
    let mut builder = tauri_plugin_log::Builder::new()
        .level(level)
        .target(Target::new(TargetKind::LogDir {
            file_name: Some("jarvis-desktop".into()),
        }));
    if cfg!(debug_assertions) {
        builder = builder.target(Target::new(TargetKind::Stdout));
    }
    builder.build()
}

fn updater(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    if crate::updater::ENABLED {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    }
}
