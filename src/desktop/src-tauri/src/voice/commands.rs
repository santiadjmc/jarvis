use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use crate::commands::CommandError;
use crate::hotkey::{self, Chord, Severity};
use crate::service::{HotkeyService, RebindError};

use super::capture::{list_inputs, list_outputs, DeviceInfo};
use super::controller::{Msg, StateInfo};
use super::gpu;
use super::lang::Lang;
use super::models::{self, Progress, ProgressSink, Spec};
use super::runtime::{TalkService, VoiceService, MODEL_EVENT};
use super::settings::VoiceSettings;

type CommandResult<T> = Result<T, CommandError>;
type Service<'a> = State<'a, Arc<VoiceService>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    #[serde(flatten)]
    spec: &'static Spec,
    installed: bool,
    downloading: bool,
    disk_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Devices {
    inputs: Vec<DeviceInfo>,
    outputs: Vec<DeviceInfo>,
}

#[tauri::command]
pub fn voice_state(service: Service<'_>) -> Option<StateInfo> {
    service.state()
}

#[tauri::command]
pub fn voice_settings_get(service: Service<'_>) -> VoiceSettings {
    service.settings()
}

fn apply_talk_shortcut(
    app: &AppHandle,
    service: &VoiceService,
    talk: &HotkeyService,
    summon: &HotkeyService,
    next: Option<&str>,
) -> CommandResult<Option<String>> {
    let Some(accelerator) = next else {
        if service.talk_started() {
            talk.release(app);
        }
        return Ok(None);
    };
    let validation = hotkey::validate(accelerator);
    if let Some(error) = validation.error {
        return Err(CommandError::new("invalid_hotkey", error));
    }
    if let Some(conflict) = validation.conflict {
        if conflict.severity == Severity::Blocked {
            return Err(CommandError::new("hotkey_blocked", conflict.reason));
        }
    }
    let chord = Chord::parse(accelerator)
        .map_err(|error| CommandError::new("invalid_hotkey", error.to_string()))?;
    if summon.status().accelerator == chord.canonical() {
        return Err(CommandError::new(
            "hotkey_in_use",
            "That is already the summon shortcut. Pick a different one.",
        ));
    }
    let outcome = if service.talk_started() {
        talk.rebind(app, chord)
    } else {
        let status = talk.start_with(app, chord);
        if status.registered {
            Ok(status)
        } else {
            Err(RebindError::Unavailable(status.message.unwrap_or_else(
                || "The shortcut could not be registered.".into(),
            )))
        }
    };
    match outcome {
        Ok(_) => {
            service.mark_talk_started();
            Ok(Some(chord.canonical()))
        }
        Err(RebindError::InUse(message)) => Err(CommandError::new("hotkey_in_use", message)),
        Err(RebindError::Unavailable(message)) => {
            Err(CommandError::new("hotkey_unavailable", message))
        }
    }
}

#[tauri::command]
pub fn voice_settings_set(
    app: AppHandle,
    service: Service<'_>,
    talk: State<'_, TalkService>,
    summon: State<'_, HotkeyService>,
    patch: Value,
) -> CommandResult<VoiceSettings> {
    let current = service.settings();
    let mut next = current.merged(&patch).ok_or_else(|| {
        CommandError::new("invalid_settings", "Those voice settings are not valid.")
    })?;
    if next.speech_device != current.speech_device {
        gpu::forgive(service.store.root());
    }
    if next.talk_shortcut != current.talk_shortcut {
        next.talk_shortcut = apply_talk_shortcut(
            &app,
            &service,
            &talk.0,
            &summon,
            next.talk_shortcut.as_deref(),
        )?;
    }
    service
        .apply(next.clone())
        .map_err(|error| CommandError::new("store_failed", error.to_string()))?;
    Ok(next)
}

#[tauri::command]
pub fn voice_devices() -> Devices {
    Devices {
        inputs: list_inputs(),
        outputs: list_outputs(),
    }
}

#[tauri::command]
pub fn voice_models(service: Service<'_>) -> Vec<ModelInfo> {
    models::CATALOG
        .iter()
        .filter(|spec| spec.kind != models::Kind::Runtime || gpu::supported())
        .map(|spec| ModelInfo {
            spec,
            installed: service.store.is_installed(spec.id),
            downloading: service.store.is_downloading(spec.id),
            disk_bytes: service.store.disk_bytes(spec.id),
        })
        .collect()
}

#[tauri::command]
pub fn voice_model_download(app: AppHandle, service: Service<'_>, id: String) -> CommandResult<()> {
    if models::spec(&id).is_none() {
        return Err(CommandError::new(
            "unknown_model",
            "That model does not exist.",
        ));
    }
    if service.store.is_downloading(&id) {
        return Ok(());
    }
    let service = service.inner().clone();
    tauri::async_runtime::spawn(async move {
        let emitter = app.clone();
        let sink: ProgressSink = Arc::new(move |progress: Progress| {
            let _ = emitter.emit(MODEL_EVENT, &progress);
        });
        if service.store.download(&id, sink).await.is_ok() {
            service.send(Msg::Settings(Box::new(service.settings())));
        }
    });
    Ok(())
}

#[tauri::command]
pub fn voice_model_cancel(service: Service<'_>, id: String) {
    service.store.cancel(&id);
}

#[tauri::command]
pub fn voice_model_remove(app: AppHandle, service: Service<'_>, id: String) -> CommandResult<()> {
    if service.store.is_downloading(&id) {
        return Err(CommandError::new(
            "busy",
            "Cancel the download before removing it.",
        ));
    }
    service.engines.forget(&id);
    if id == gpu::RUNTIME_ID {
        gpu::forgive(service.store.root());
    }
    service
        .store
        .remove(&id)
        .map_err(|error| CommandError::new("remove_failed", error.to_string()))?;
    let _ = app.emit(
        MODEL_EVENT,
        &Progress {
            id,
            state: models::ProgressState::Removed,
            received: 0,
            total: 0,
            error: None,
        },
    );
    service.send(Msg::Settings(Box::new(service.settings())));
    Ok(())
}

#[tauri::command]
pub fn voice_gpu_status(service: Service<'_>) -> gpu::Status {
    gpu::status(service.store.root())
}

#[tauri::command]
pub fn voice_restart(app: AppHandle) {
    app.restart();
}

#[tauri::command]
pub fn voice_wake_supports(service: Service<'_>, phrase: String) -> Option<bool> {
    service.engines.wake_supports(&phrase)
}

#[tauri::command]
pub fn voice_meter(service: Service<'_>, on: bool) {
    service.send(Msg::Meter(on));
}

#[tauri::command]
pub fn voice_wake_test(service: Service<'_>, on: bool) {
    service.send(Msg::WakeTest(on));
}

#[tauri::command]
pub fn voice_turn_origin(service: Service<'_>, spoken: bool) {
    service.send(Msg::TurnOrigin { spoken });
}

#[tauri::command]
pub fn voice_test_listen(service: Service<'_>) {
    service.send(Msg::StartTest);
}

#[tauri::command]
pub fn voice_listen(service: Service<'_>) {
    service.send(Msg::Listen);
}

#[tauri::command]
pub fn voice_finish(service: Service<'_>) {
    service.send(Msg::Finish);
}

#[tauri::command]
pub fn voice_presence(service: Service<'_>, active: bool) {
    service.set_presence(active);
}

#[tauri::command]
pub fn voice_speak(service: Service<'_>, text: String, language: Option<String>) {
    service.send(Msg::Speak {
        text,
        language: language.as_deref().and_then(Lang::parse),
    });
}

#[tauri::command]
pub fn voice_speak_more(service: Service<'_>, text: String, language: Option<String>) {
    service.send(Msg::SpeakMore {
        text,
        language: language.as_deref().and_then(Lang::parse),
    });
}

#[tauri::command]
pub fn voice_reply_expects(service: Service<'_>, expects: bool) {
    service.send(Msg::ReplyExpects(expects));
}

#[tauri::command]
pub fn voice_stop_speaking(service: Service<'_>) {
    service.send(Msg::StopSpeaking);
}

#[tauri::command]
pub fn voice_cancel(service: Service<'_>) {
    service.send(Msg::Cancel);
}

#[tauri::command]
pub fn voice_pause(service: Service<'_>, paused: bool) {
    service.send(Msg::Paused(paused));
}
