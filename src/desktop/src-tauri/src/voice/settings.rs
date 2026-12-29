use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

const FILE: &str = "voice.json";
const KEY: &str = "settings";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Location {
    #[default]
    Local,
    Server,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SpeakMode {
    Always,
    #[default]
    Voice,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SpeechDevice {
    #[default]
    Auto,
    Gpu,
    Cpu,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum WakeEngine {
    #[default]
    Neural,
    Keywords,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FollowUpMode {
    #[default]
    Question,
    Always,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VoiceSettings {
    pub location: Location,
    pub wake_enabled: bool,
    pub wake_phrase: String,
    pub wake_sensitivity: f32,
    pub wake_engine: WakeEngine,
    pub wake_verify: bool,
    pub wake_owner_peak: Option<f32>,
    pub follow_up: bool,
    pub follow_up_mode: FollowUpMode,
    pub follow_up_secs: f32,
    pub follow_up_chain: u8,
    pub ptt_enabled: bool,
    pub talk_shortcut: Option<String>,
    pub input_device: Option<String>,
    pub output_device: Option<String>,
    pub speak_mode: SpeakMode,
    pub language: Option<String>,
    pub local_stt: String,
    pub local_tts: String,
    pub local_tts_voice: i32,
    pub english_voice: String,
    pub spanish_voice: String,
    pub speech_device: SpeechDevice,
    pub server_stt_engine: Option<String>,
    pub server_tts_engine: Option<String>,
    pub server_tts_voice: Option<String>,
    pub keep_recordings: bool,
}

pub const DEFAULT_FOLLOW_UP_SECS: f32 = 6.0;
pub const DEFAULT_FOLLOW_UP_CHAIN: u8 = 3;
pub const MIN_FOLLOW_UP_SECS: f32 = 2.0;
pub const MAX_FOLLOW_UP_SECS: f32 = 20.0;
pub const MAX_FOLLOW_UP_CHAIN: u8 = 10;
pub const DEFAULT_PHRASE: &str = "Hey Jarvis";
pub const DEFAULT_LOCAL_STT: &str = "zipformer-en-20m";
pub const DEFAULT_LOCAL_TTS: &str = "piper-lessac";
pub use super::models::{DEFAULT_ENGLISH_VOICE, DEFAULT_SPANISH_VOICE};

impl Default for VoiceSettings {
    fn default() -> Self {
        Self {
            location: Location::Local,
            wake_enabled: false,
            wake_phrase: DEFAULT_PHRASE.into(),
            wake_sensitivity: 0.5,
            wake_engine: WakeEngine::Neural,
            wake_verify: true,
            wake_owner_peak: None,
            follow_up: true,
            follow_up_mode: FollowUpMode::Question,
            follow_up_secs: DEFAULT_FOLLOW_UP_SECS,
            follow_up_chain: DEFAULT_FOLLOW_UP_CHAIN,
            ptt_enabled: true,
            talk_shortcut: None,
            input_device: None,
            output_device: None,
            speak_mode: SpeakMode::Voice,
            language: None,
            local_stt: DEFAULT_LOCAL_STT.into(),
            local_tts: DEFAULT_LOCAL_TTS.into(),
            local_tts_voice: 0,
            english_voice: DEFAULT_ENGLISH_VOICE.into(),
            spanish_voice: DEFAULT_SPANISH_VOICE.into(),
            speech_device: SpeechDevice::Auto,
            server_stt_engine: None,
            server_tts_engine: None,
            server_tts_voice: None,
            keep_recordings: false,
        }
    }
}

fn voice_or(value: &str, default: &str) -> String {
    let trimmed = value.trim();
    let known = super::models::KOKORO_MULTI_VOICES
        .iter()
        .find(|name| name.eq_ignore_ascii_case(trimmed));
    known.map_or_else(|| default.to_string(), |name| (*name).to_string())
}

fn clean(value: Option<String>) -> Option<String> {
    value.and_then(|text| {
        let trimmed = text.trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    })
}

impl VoiceSettings {
    pub fn sanitised(mut self) -> Self {
        self.wake_phrase = normalise_phrase(&self.wake_phrase);
        if self.wake_phrase.is_empty() {
            self.wake_phrase = DEFAULT_PHRASE.into();
        }
        self.wake_sensitivity = if self.wake_sensitivity.is_finite() {
            self.wake_sensitivity.clamp(0.0, 1.0)
        } else {
            0.5
        };
        self.wake_owner_peak = self
            .wake_owner_peak
            .filter(|peak| peak.is_finite())
            .map(|peak| peak.clamp(0.0, 1.0));
        self.follow_up_secs = if self.follow_up_secs.is_finite() {
            self.follow_up_secs
                .clamp(MIN_FOLLOW_UP_SECS, MAX_FOLLOW_UP_SECS)
        } else {
            DEFAULT_FOLLOW_UP_SECS
        };
        self.follow_up_chain = self.follow_up_chain.clamp(1, MAX_FOLLOW_UP_CHAIN);
        self.talk_shortcut = clean(self.talk_shortcut);
        self.input_device = clean(self.input_device);
        self.output_device = clean(self.output_device);
        self.language = clean(self.language);
        self.server_stt_engine = clean(self.server_stt_engine);
        self.server_tts_engine = clean(self.server_tts_engine);
        self.server_tts_voice = clean(self.server_tts_voice);
        if self.local_stt.trim().is_empty() {
            self.local_stt = DEFAULT_LOCAL_STT.into();
        }
        if self.local_tts.trim().is_empty() {
            self.local_tts = DEFAULT_LOCAL_TTS.into();
        }
        self.local_tts_voice = self.local_tts_voice.clamp(0, 255);
        self.english_voice = voice_or(&self.english_voice, DEFAULT_ENGLISH_VOICE);
        self.spanish_voice = voice_or(&self.spanish_voice, DEFAULT_SPANISH_VOICE);
        self
    }

    pub fn merged(&self, patch: &Value) -> Option<Self> {
        let mut base = serde_json::to_value(self).ok()?;
        let target = base.as_object_mut()?;
        for (key, value) in patch.as_object()? {
            target.insert(key.clone(), value.clone());
        }
        serde_json::from_value::<Self>(base)
            .ok()
            .map(Self::sanitised)
    }
}

pub fn normalise_phrase(raw: &str) -> String {
    raw.split_whitespace()
        .map(|word| {
            word.chars()
                .filter(|c| c.is_alphanumeric() || *c == '\'')
                .collect::<String>()
        })
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn parse(value: Option<Value>) -> VoiceSettings {
    value
        .and_then(|raw| serde_json::from_value::<VoiceSettings>(raw).ok())
        .unwrap_or_default()
        .sanitised()
}

pub fn load(app: &AppHandle) -> VoiceSettings {
    parse(app.store(FILE).ok().and_then(|store| store.get(KEY)))
}

pub fn save(app: &AppHandle, settings: &VoiceSettings) -> Result<(), tauri_plugin_store::Error> {
    let store = app.store(FILE)?;
    store.set(KEY, json!(settings));
    store.save()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_keep_the_always_on_mic_opt_in() {
        let settings = VoiceSettings::default();
        assert_eq!(settings.location, Location::Local);
        assert!(!settings.wake_enabled);
        assert!(settings.ptt_enabled);
        assert_eq!(settings.wake_phrase, "Hey Jarvis");
        assert_eq!(settings.speak_mode, SpeakMode::Voice);
        assert!(!settings.keep_recordings);
        assert!(settings.talk_shortcut.is_none());
    }

    #[test]
    fn the_follow_up_defaults_are_on_for_six_seconds_and_three_in_a_row() {
        let settings = VoiceSettings::default();
        assert!(settings.follow_up);
        assert_eq!(settings.follow_up_secs, 6.0);
        assert_eq!(settings.follow_up_chain, 3);
        assert_eq!(settings.wake_engine, WakeEngine::Neural);
        assert!(settings.wake_verify);
        assert!(settings.wake_owner_peak.is_none());
    }

    #[test]
    fn follow_up_and_calibration_values_are_clamped() {
        let settings = VoiceSettings {
            follow_up_secs: 900.0,
            follow_up_chain: 200,
            wake_owner_peak: Some(4.0),
            ..VoiceSettings::default()
        }
        .sanitised();
        assert_eq!(settings.follow_up_secs, MAX_FOLLOW_UP_SECS);
        assert_eq!(settings.follow_up_chain, MAX_FOLLOW_UP_CHAIN);
        assert_eq!(settings.wake_owner_peak, Some(1.0));
        let low = VoiceSettings {
            follow_up_secs: f32::NAN,
            follow_up_chain: 0,
            wake_owner_peak: Some(f32::NAN),
            ..VoiceSettings::default()
        }
        .sanitised();
        assert_eq!(low.follow_up_secs, DEFAULT_FOLLOW_UP_SECS);
        assert_eq!(low.follow_up_chain, 1);
        assert!(low.wake_owner_peak.is_none());
    }

    #[test]
    fn old_settings_files_without_the_new_fields_still_load() {
        let loaded = parse(Some(json!({"wakeEnabled": true, "wakeSensitivity": 0.7})));
        assert!(loaded.wake_enabled);
        assert!(loaded.follow_up);
        assert_eq!(loaded.wake_engine, WakeEngine::Neural);
    }

    #[test]
    fn round_trips_through_json() {
        let mut settings = VoiceSettings {
            location: Location::Server,
            wake_enabled: true,
            talk_shortcut: Some("Ctrl+Alt+T".into()),
            server_tts_voice: Some("amy".into()),
            ..VoiceSettings::default()
        };
        settings.speak_mode = SpeakMode::Always;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["location"], "server");
        assert_eq!(json["speakMode"], "always");
        assert_eq!(json["talkShortcut"], "Ctrl+Alt+T");
        assert_eq!(parse(Some(json)), settings);
    }

    #[test]
    fn unknown_or_broken_stored_values_fall_back_to_defaults() {
        assert_eq!(parse(None), VoiceSettings::default());
        assert_eq!(parse(Some(json!("nope"))), VoiceSettings::default());
        assert_eq!(
            parse(Some(json!({"location": "moon"}))),
            VoiceSettings::default()
        );
        let partial = parse(Some(json!({"wakeEnabled": true})));
        assert!(partial.wake_enabled);
        assert!(partial.ptt_enabled);
    }

    #[test]
    fn sanitising_trims_and_clamps() {
        let settings = VoiceSettings {
            wake_phrase: "  hey,  jarvis!! ".into(),
            wake_sensitivity: 4.0,
            input_device: Some("  ".into()),
            local_tts_voice: -3,
            ..VoiceSettings::default()
        }
        .sanitised();
        assert_eq!(settings.wake_phrase, "hey jarvis");
        assert_eq!(settings.wake_sensitivity, 1.0);
        assert_eq!(settings.input_device, None);
        assert_eq!(settings.local_tts_voice, 0);
        let empty = VoiceSettings {
            wake_phrase: "!!".into(),
            wake_sensitivity: f32::NAN,
            ..VoiceSettings::default()
        }
        .sanitised();
        assert_eq!(empty.wake_phrase, DEFAULT_PHRASE);
        assert_eq!(empty.wake_sensitivity, 0.5);
    }

    #[test]
    fn the_language_voices_default_to_george_and_alex() {
        let settings = VoiceSettings::default();
        assert_eq!(settings.english_voice, "bm_george");
        assert_eq!(settings.spanish_voice, "em_alex");
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["englishVoice"], "bm_george");
        assert_eq!(json["spanishVoice"], "em_alex");
    }

    #[test]
    fn an_unknown_or_blank_language_voice_falls_back_to_its_default() {
        let settings = VoiceSettings {
            english_voice: "  ".into(),
            spanish_voice: "nobody".into(),
            ..VoiceSettings::default()
        }
        .sanitised();
        assert_eq!(settings.english_voice, DEFAULT_ENGLISH_VOICE);
        assert_eq!(settings.spanish_voice, DEFAULT_SPANISH_VOICE);
        let chosen = parse(Some(
            json!({"spanishVoice": "EF_DORA", "englishVoice": "am_adam"}),
        ));
        assert_eq!(chosen.spanish_voice, "ef_dora");
        assert_eq!(chosen.english_voice, "am_adam");
        let old = parse(Some(json!({"localTts": "kokoro-en-fp32"})));
        assert_eq!(old.english_voice, DEFAULT_ENGLISH_VOICE);
        assert_eq!(old.spanish_voice, DEFAULT_SPANISH_VOICE);
    }

    #[test]
    fn merging_a_patch_changes_only_the_named_fields() {
        let base = VoiceSettings::default();
        let next = base
            .merged(&json!({"location": "server", "wakeEnabled": true, "inputDevice": "USB mic"}))
            .unwrap();
        assert_eq!(next.location, Location::Server);
        assert!(next.wake_enabled);
        assert_eq!(next.input_device.as_deref(), Some("USB mic"));
        assert_eq!(next.wake_phrase, base.wake_phrase);
        assert!(base.merged(&json!({"location": "moon"})).is_none());
        assert!(base.merged(&json!(5)).is_none());
        let cleared = next.merged(&json!({"inputDevice": null})).unwrap();
        assert_eq!(cleared.input_device, None);
    }
}
