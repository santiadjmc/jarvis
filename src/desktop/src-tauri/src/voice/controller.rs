use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::capture::{AudioError, ErrorSink, FrameSink};
use super::choice::{self, Pick};
use super::followup::{self, FollowUp};
use super::lang::{self, Lang};
use super::local::Transcribe;
use super::pcm::{i16_to_f32, meter, pcm_from_bytes, rms, FRAME_SAMPLES};
use super::playback::DrainSink;
use super::router::PressAction;
use super::sentence;
use super::server::{self, ServerMsg, ServerStt, SttOptions, Transport, TtsOptions};
use super::settings::{Location, SpeechDevice, VoiceSettings};
use super::vad::{Endpoint, EndpointConfig, Endpointer, Gate};
use super::wake::{heard_wake_word, Grade, Reading, Thresholds};
use super::wakephrase;

const LEVEL_EVERY: Duration = Duration::from_millis(50);
const PREROLL_FRAMES: usize = 40;
const LOOKBACK_FRAMES: usize = 12;
const HISTORY_FRAMES: usize = 100;
const SPEAKER_IDLE: Duration = Duration::from_secs(6);
const FINAL_TIMEOUT: Duration = Duration::from_secs(25);
const SPEAK_CHARS: usize = 220;
const WAKE_SETTLE_MS: u32 = 200;
const FRAME_MS: u32 = 20;
const WAKE_LAG_MS: u32 = 400;
const MAX_SPEAK_RETRIES: u8 = 2;
const WAKE_SEED_MS: u32 = 1800;
const FOLLOW_UP_SEED_FRAMES: usize = 40;
const WAKE_CHECK_TIMEOUT: Duration = Duration::from_secs(4);
const LANGUAGE_NOTICE: &str = "language_model_missing";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Wake,
    Talk,
    Mic,
    Test,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Off,
    Armed,
    Listening,
    Transcribing,
    Speaking,
    FollowUp,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateInfo {
    pub phase: Phase,
    pub source: Option<Source>,
    pub paused: bool,
    pub mic_live: bool,
    pub wake_ready: bool,
    pub error: Option<String>,
    pub location: Location,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    State(StateInfo),
    #[serde(rename_all = "camelCase")]
    Level {
        level: f32,
        speaking: bool,
    },
    #[serde(rename_all = "camelCase")]
    Partial {
        turn: u64,
        text: String,
        source: Source,
    },
    #[serde(rename_all = "camelCase")]
    Final {
        turn: u64,
        text: String,
        source: Source,
        latency_ms: u64,
        language: Lang,
    },
    #[serde(rename_all = "camelCase")]
    Notice {
        code: String,
        message: String,
        source: Option<Source>,
    },
    #[serde(rename_all = "camelCase")]
    Spoke {
        first_audio_ms: u64,
        location: Location,
    },
    #[serde(rename_all = "camelCase")]
    WakeScore {
        score: f32,
        low: f32,
        high: f32,
    },
    #[serde(rename_all = "camelCase")]
    WakeHeard {
        score: f32,
        outcome: String,
        heard: Option<String>,
    },
}

pub trait Out: Send + Sync {
    fn event(&self, event: Event);
    fn show_overlay(&self);
    fn mic_live(&self, live: bool);
    fn recording(&self, samples: Vec<i16>);
}

pub trait Mic: Send {}

pub trait Speaker: Send + Sync {
    fn begin(&self, on_drain: DrainSink);
    fn push(&self, samples: &[f32], rate: u32);
    fn finish(&self);
    fn stop(&self);
    fn level(&self) -> f32;
    fn drained(&self) -> bool;
}

pub trait Hardware: Send + Sync {
    fn open_mic(
        &self,
        device: Option<&str>,
        frames: FrameSink,
        errors: ErrorSink,
    ) -> Result<Box<dyn Mic>, AudioError>;
    fn open_speaker(
        &self,
        device: Option<&str>,
        errors: ErrorSink,
    ) -> Result<Arc<dyn Speaker>, AudioError>;
}

pub trait WakeDetector: Send {
    fn feed(&mut self, frame: &[i16]) -> bool;
    fn read(&mut self, frame: &[i16]) -> Reading {
        Reading {
            grade: if self.feed(frame) {
                Grade::Confident(1.0)
            } else {
                Grade::None
            },
            score: None,
        }
    }
    fn continuous(&self) -> bool {
        false
    }
    fn thresholds(&self) -> Option<Thresholds> {
        None
    }
    fn reset(&mut self) {}
}

pub trait Engines: Send + Sync {
    fn stt_installed(&self, id: &str) -> bool;
    fn stt_session(
        &self,
        id: &str,
        language: Option<&str>,
        previous: Lang,
    ) -> Result<Box<dyn Transcribe>, String>;
    fn tts_installed(&self, id: &str) -> bool;
    fn synth(&self, job: &SynthJob<'_>) -> Result<(Vec<f32>, u32), String>;
    fn take_note(&self) -> Option<String> {
        None
    }
    fn warm(&self, _job: &SynthJob<'_>) {}
    fn wake_installed(&self) -> bool;
    fn wake_session(&self, phrase: &str, sensitivity: f32)
        -> Result<Box<dyn WakeDetector>, String>;
    fn wake_session_for(&self, settings: &VoiceSettings) -> Result<Box<dyn WakeDetector>, String> {
        self.wake_session(&settings.wake_phrase, settings.wake_sensitivity)
    }
    fn prewarm(&self, settings: &VoiceSettings);
}

pub struct SynthJob<'a> {
    pub id: &'a str,
    pub text: &'a str,
    pub voice: i32,
    pub device: SpeechDevice,
    pub lang: Lang,
}

pub type TransportSource = Arc<dyn Fn() -> Option<Arc<dyn Transport>> + Send + Sync>;

pub struct Deps {
    pub out: Arc<dyn Out>,
    pub hw: Arc<dyn Hardware>,
    pub engines: Arc<dyn Engines>,
    pub transport: TransportSource,
}

pub enum Msg {
    Frame(Vec<i16>),
    Arm,
    Disarm,
    Press(PressAction),
    StartTest,
    Listen,
    Finish,
    Cancel,
    Settings(Box<VoiceSettings>),
    Paused(bool),
    Meter(bool),
    WakeTest(bool),
    TurnOrigin {
        spoken: bool,
    },
    WakeChecked {
        id: u64,
        score: f32,
        result: Result<String, String>,
    },
    Server(ServerMsg),
    ServerAudio {
        request_id: String,
        pcm: Vec<u8>,
    },
    Speak {
        text: String,
        language: Option<Lang>,
    },
    SpeakMore {
        text: String,
        language: Option<Lang>,
    },
    ReplyExpects(bool),
    EngineNote(String),
    StopSpeaking,
    Transcribed {
        turn: u64,
        result: Result<String, String>,
        language: Option<Lang>,
    },
    PlaybackDone(u64),
    FirstAudio {
        generation: u64,
        ms: u64,
    },
    MicFailed {
        generation: u64,
        error: AudioError,
    },
    SpeakerFailed {
        generation: u64,
        error: AudioError,
    },
    Tick,
}

enum Recognizer {
    Local(Option<Box<dyn Transcribe>>),
    Server(Box<ServerStt>),
}

struct Turn {
    id: u64,
    source: Source,
    recognizer: Recognizer,
    endpointer: Option<Endpointer>,
    samples: Vec<i16>,
    frames: usize,
    follow_up: bool,
}

struct WakeCheck {
    id: u64,
    started: Instant,
}

struct Pending {
    id: u64,
    source: Source,
    follow_up: bool,
    request_id: Option<String>,
    ended: Instant,
    deadline: Instant,
}

enum SpeakKind {
    Local,
    Server {
        request_id: String,
        rate: Option<u32>,
    },
}

struct SpeechQueue {
    state: Mutex<(VecDeque<String>, bool)>,
}

impl SpeechQueue {
    fn new(items: Vec<String>) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new((items.into(), false)),
        })
    }

    fn push(&self, items: Vec<String>) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.1 {
            return false;
        }
        state.0.extend(items);
        true
    }

    fn next(&self) -> Option<String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let item = state.0.pop_front();
        if item.is_none() {
            state.1 = true;
        }
        item
    }
}

struct Speech {
    generation: u64,
    kind: SpeakKind,
    started: Instant,
    first_audio: bool,
}

pub struct Controller {
    deps: Deps,
    tx: Sender<Msg>,
    settings: VoiceSettings,
    paused: bool,
    phase: Phase,
    source: Option<Source>,
    mic: Option<Box<dyn Mic>>,
    mic_generation: u64,
    mic_error: Option<AudioError>,
    meter_users: u32,
    wake: Option<Box<dyn WakeDetector>>,
    wake_build_error: Option<String>,
    wake_test: u32,
    wake_check: Option<WakeCheck>,
    next_check: u64,
    follow: FollowUp,
    follow_holdoff: Duration,
    follow_window: Option<Duration>,
    reply_text: String,
    reply_expects: Option<bool>,
    reply_done: bool,
    gate: Gate,
    lookback: VecDeque<Vec<i16>>,
    history: VecDeque<Vec<i16>>,
    preroll: VecDeque<Vec<i16>>,
    armed_for_talk: bool,
    turn: Option<Turn>,
    pending: Option<Pending>,
    next_turn: u64,
    speaker: Option<Arc<dyn Speaker>>,
    speaker_generation: u64,
    speaker_last_used: Instant,
    speech: Option<Speech>,
    queue: Option<Arc<SpeechQueue>>,
    later: Vec<String>,
    language: Lang,
    reply_lang: Lang,
    language_notified: bool,
    last_text: Option<String>,
    speak_retries: u8,
    generation: Arc<AtomicU64>,
    last_level: Instant,
    last_published: Option<StateInfo>,
    last_mic_live: bool,
}

impl Controller {
    pub fn new(deps: Deps, tx: Sender<Msg>) -> Self {
        Self {
            deps,
            tx,
            settings: VoiceSettings::default(),
            paused: false,
            phase: Phase::Off,
            source: None,
            mic: None,
            mic_generation: 0,
            mic_error: None,
            meter_users: 0,
            wake: None,
            wake_build_error: None,
            wake_test: 0,
            wake_check: None,
            next_check: 1,
            follow: FollowUp::default(),
            follow_holdoff: followup::ECHO_HOLDOFF,
            follow_window: None,
            reply_text: String::new(),
            reply_expects: None,
            reply_done: false,
            gate: Gate::default(),
            lookback: VecDeque::new(),
            history: VecDeque::new(),
            preroll: VecDeque::new(),
            armed_for_talk: false,
            turn: None,
            pending: None,
            next_turn: 1,
            speaker: None,
            speaker_generation: 0,
            speaker_last_used: Instant::now(),
            speech: None,
            queue: None,
            later: Vec::new(),
            language: Lang::default(),
            reply_lang: Lang::default(),
            language_notified: false,
            last_text: None,
            speak_retries: 0,
            generation: Arc::new(AtomicU64::new(0)),
            last_level: Instant::now(),
            last_published: None,
            last_mic_live: false,
        }
    }

    #[cfg(test)]
    pub fn tune_follow_up(&mut self, holdoff: Duration, window: Option<Duration>) {
        self.follow_holdoff = holdoff;
        self.follow_window = window;
    }

    #[cfg(test)]
    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn busy(&self) -> bool {
        self.turn.is_some()
            || self.pending.is_some()
            || self.speech.is_some()
            || self.meter_users > 0
            || self.armed_for_talk
            || self.follow.is_open()
    }

    pub fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Frame(frame) => self.on_frame(frame),
            Msg::Arm => self.arm(),
            Msg::Disarm => self.disarm(),
            Msg::Press(PressAction::BeginTalk) => self.begin_turn(Source::Talk),
            Msg::Press(PressAction::EndTalk) => self.end_talk(),
            Msg::Press(PressAction::Toggle) => self.disarm(),
            Msg::StartTest => self.begin_turn(Source::Test),
            Msg::Listen => self.begin_turn(Source::Mic),
            Msg::Finish => self.end_turn(),
            Msg::Cancel => self.cancel(),
            Msg::Settings(settings) => self.apply_settings(*settings),
            Msg::Paused(paused) => self.set_paused(paused),
            Msg::Meter(on) => self.meter(on),
            Msg::WakeTest(on) => self.wake_test(on),
            Msg::TurnOrigin { spoken } => self.turn_origin(spoken),
            Msg::WakeChecked { id, score, result } => self.on_wake_checked(id, score, result),
            Msg::Server(message) => self.on_server(message),
            Msg::ServerAudio { request_id, pcm } => self.on_server_audio(&request_id, &pcm),
            Msg::Speak { text, language } => {
                self.reset_reply();
                self.reply_text.push_str(&sentence::spoken(&text));
                self.speak(&text, language);
            }
            Msg::SpeakMore { text, language } => self.speak_more(&text, language),
            Msg::ReplyExpects(expects) => self.on_reply_expects(expects),
            Msg::EngineNote(note) => self.notice("speech_device", note, None),
            Msg::StopSpeaking => {
                if self.speech.is_some() {
                    self.follow.close();
                }
                self.stop_speaking();
            }
            Msg::Transcribed {
                turn,
                result,
                language,
            } => self.on_transcribed(turn, result, language),
            Msg::PlaybackDone(generation) => self.on_playback_done(generation),
            Msg::FirstAudio { generation, ms } => self.on_first_audio(generation, ms),
            Msg::MicFailed { generation, error } => self.on_mic_failed(generation, error),
            Msg::SpeakerFailed { generation, error } => self.on_speaker_failed(generation, error),
            Msg::Tick => self.tick(),
        }
    }

    fn warm_voice(&self, lang: Lang) {
        if self.settings.location != Location::Local || self.speech.is_some() {
            return;
        }
        let engines = self.deps.engines.clone();
        let Pick::Ready(chosen) =
            choice::pick(&self.settings, lang, |id| engines.tts_installed(id))
        else {
            return;
        };
        if !engines.tts_installed(&chosen.model) {
            return;
        }
        engines.warm(&SynthJob {
            id: &chosen.model,
            text: "",
            voice: chosen.voice,
            device: self.settings.speech_device,
            lang,
        });
    }

    fn language_model_notice(&mut self) {
        if self.language_notified {
            return;
        }
        self.language_notified = true;
        self.notice(
            LANGUAGE_NOTICE,
            "Jarvis is answering in Spanish, but the multilingual voice is not installed, so the English voice is reading it.",
            None,
        );
    }

    fn notice(&self, code: &str, message: impl Into<String>, source: Option<Source>) {
        self.deps.out.event(Event::Notice {
            code: code.into(),
            message: message.into(),
            source,
        });
    }

    fn wake_wanted(&self) -> bool {
        self.settings.wake_enabled || self.wake_test > 0
    }

    fn wake_active(&self) -> bool {
        self.wake_wanted() && !self.paused && self.wake.is_some()
    }

    fn want_mic(&self) -> bool {
        self.turn.is_some()
            || self.armed_for_talk
            || self.meter_users > 0
            || self.follow.is_open()
            || self.wake_active()
    }

    fn resting_phase(&self) -> Phase {
        if self.follow.is_open() {
            Phase::FollowUp
        } else if self.wake_active() {
            Phase::Armed
        } else {
            Phase::Off
        }
    }

    fn publish(&mut self) {
        let info = StateInfo {
            phase: self.phase,
            source: self.source,
            paused: self.paused,
            mic_live: self.mic.is_some(),
            wake_ready: self.wake.is_some(),
            error: self
                .wake_build_error
                .clone()
                .or_else(|| self.mic_error.as_ref().map(|e| e.message().to_string())),
            location: self.settings.location,
        };
        let live = info.mic_live;
        if self.last_published.as_ref() != Some(&info) {
            self.last_published = Some(info.clone());
            self.deps.out.event(Event::State(info));
        }
        if live != self.last_mic_live {
            self.last_mic_live = live;
            self.deps.out.mic_live(live);
        }
    }

    fn settle(&mut self) {
        if self.turn.is_some() {
            self.phase = Phase::Listening;
        } else if self.pending.is_some() {
            self.phase = Phase::Transcribing;
        } else if self.speech.is_some() {
            self.phase = Phase::Speaking;
            self.source = None;
        } else {
            self.phase = self.resting_phase();
            self.source = None;
        }
        self.reconcile();
        self.publish();
    }

    fn reconcile(&mut self) {
        if self.want_mic() {
            if self.mic.is_none() && self.mic_error.is_none() {
                self.open_mic();
            }
        } else if self.mic.is_some() {
            self.mic = None;
            self.preroll.clear();
            self.lookback.clear();
            self.history.clear();
            self.history.clear();
        }
    }

    fn open_mic(&mut self) {
        let frames_tx = self.tx.clone();
        let frames: FrameSink = Arc::new(move |frame| {
            let _ = frames_tx.send(Msg::Frame(frame));
        });
        self.mic_generation += 1;
        let generation = self.mic_generation;
        let errors_tx = self.tx.clone();
        let errors: ErrorSink = Arc::new(move |error| {
            let _ = errors_tx.send(Msg::MicFailed { generation, error });
        });
        match self
            .deps
            .hw
            .open_mic(self.settings.input_device.as_deref(), frames, errors)
        {
            Ok(mic) => {
                self.mic = Some(mic);
                self.mic_error = None;
            }
            Err(error) => {
                self.mic_error = Some(error.clone());
                self.notice(error.code(), error.message(), self.source);
                if self.turn.is_some() {
                    self.drop_turn();
                }
                self.armed_for_talk = false;
            }
        }
    }

    fn on_mic_failed(&mut self, generation: u64, error: AudioError) {
        if generation != self.mic_generation || self.mic.is_none() {
            return;
        }
        self.mic = None;
        self.mic_error = Some(error.clone());
        self.notice(error.code(), error.message(), self.source);
        self.drop_turn();
        self.armed_for_talk = false;
        self.settle();
    }

    fn on_speaker_failed(&mut self, generation: u64, error: AudioError) {
        if generation != self.speaker_generation || self.speaker.is_none() {
            return;
        }
        let drained = self.speaker.as_ref().is_some_and(|s| s.drained());
        self.speaker = None;
        let Some(generation) = self.speech.as_ref().map(|s| s.generation) else {
            log::debug!("voice: speaker closed with {error}");
            return;
        };
        if drained {
            log::debug!("voice: speaker closed after the last sample with {error}");
            self.on_playback_done(generation);
            return;
        }
        let local = matches!(
            self.speech.as_ref().map(|s| &s.kind),
            Some(SpeakKind::Local)
        );
        if local && self.speak_retries < MAX_SPEAK_RETRIES {
            if let Some(text) = self.last_text.clone() {
                self.speak_retries += 1;
                log::warn!("voice: speaker failed ({error}), trying again");
                self.speech = None;
                self.later.clear();
                self.speak_local(text, self.reply_lang);
                return;
            }
        }
        self.notice("speaker_failed", error.message(), None);
        self.stop_speaking();
    }

    fn apply_settings(&mut self, next: VoiceSettings) {
        let device_changed = next.input_device != self.settings.input_device;
        let wake_changed = next.wake_enabled != self.settings.wake_enabled
            || next.wake_phrase != self.settings.wake_phrase
            || next.wake_sensitivity != self.settings.wake_sensitivity
            || next.wake_engine != self.settings.wake_engine
            || next.wake_owner_peak != self.settings.wake_owner_peak;
        let follow_off = !next.follow_up && self.settings.follow_up;
        let output_changed = next.output_device != self.settings.output_device;
        self.settings = next;
        self.mic_error = None;
        if device_changed && self.turn.is_none() {
            self.mic = None;
        }
        if output_changed && self.speech.is_none() {
            self.speaker = None;
        }
        if follow_off {
            self.follow.close();
        }
        if wake_changed || self.wake.is_none() {
            self.build_wake();
        }
        self.deps.engines.prewarm(&self.settings);
        self.settle();
    }

    fn build_wake(&mut self) {
        self.wake = None;
        self.wake_check = None;
        self.wake_build_error = None;
        if !self.wake_wanted() {
            return;
        }
        if !self.deps.engines.wake_installed() {
            self.wake_build_error = Some("Download the wake word model in Settings, Voice.".into());
            return;
        }
        match self.deps.engines.wake_session_for(&self.settings) {
            Ok(detector) => self.wake = Some(detector),
            Err(error) => self.wake_build_error = Some(error),
        }
    }

    fn set_paused(&mut self, paused: bool) {
        if self.paused == paused {
            return;
        }
        self.paused = paused;
        if paused {
            self.follow.close();
            self.wake_check = None;
        }
        self.mic_error = None;
        self.lookback.clear();
        self.history.clear();
        self.gate = Gate::default();
        self.settle();
    }

    fn meter(&mut self, on: bool) {
        if on {
            self.meter_users += 1;
            self.mic_error = None;
        } else {
            self.meter_users = self.meter_users.saturating_sub(1);
        }
        self.settle();
    }

    fn wake_test(&mut self, on: bool) {
        if on {
            self.wake_test += 1;
            self.mic_error = None;
        } else {
            self.wake_test = self.wake_test.saturating_sub(1);
        }
        if self.wake.is_none() || (self.wake_test == 0 && !self.settings.wake_enabled) {
            self.build_wake();
        }
        self.settle();
    }

    fn turn_origin(&mut self, spoken: bool) {
        self.reset_reply();
        self.follow.note_turn(spoken, Instant::now());
        self.settle();
    }

    fn arm(&mut self) {
        if self.turn.is_some() {
            return;
        }
        self.armed_for_talk = true;
        self.preroll.clear();
        self.mic_error = None;
        self.reconcile();
        self.publish();
    }

    fn disarm(&mut self) {
        if !self.armed_for_talk {
            return;
        }
        self.armed_for_talk = false;
        self.preroll.clear();
        self.settle();
    }

    fn make_recognizer(&mut self, source: Source) -> Option<Recognizer> {
        match self.settings.location {
            Location::Local => {
                let id = self.settings.local_stt.clone();
                if !self.deps.engines.stt_installed(&id) {
                    self.notice(
                        "model_missing",
                        "Download a speech to text model in Settings, Voice, or switch to the server.",
                        Some(source),
                    );
                    return None;
                }
                match self.deps.engines.stt_session(
                    &id,
                    self.settings.language.as_deref(),
                    self.language,
                ) {
                    Ok(session) => Some(Recognizer::Local(Some(session))),
                    Err(error) => {
                        self.notice("stt_failed", error, Some(source));
                        None
                    }
                }
            }
            Location::Server => {
                let Some(transport) = (self.deps.transport)() else {
                    self.notice(
                        "offline",
                        "Jarvis is not connected to the server.",
                        Some(source),
                    );
                    return None;
                };
                let options = SttOptions {
                    engine: self.settings.server_stt_engine.clone(),
                    language: self.settings.language.clone(),
                };
                match ServerStt::start(transport, &options) {
                    Ok(stt) => Some(Recognizer::Server(Box::new(stt))),
                    Err(error) => {
                        self.notice("offline", error, Some(source));
                        None
                    }
                }
            }
        }
    }

    fn begin_turn(&mut self, source: Source) {
        if self.turn.is_some() || self.pending.is_some() {
            if self.pending.is_some() {
                self.pending = None;
            } else {
                return;
            }
        }
        if self.speech.is_some() {
            self.stop_speaking();
        }
        let follow_up = self.follow.take_start();
        self.follow.pause();
        let Some(recognizer) = self.make_recognizer(source) else {
            self.armed_for_talk = false;
            self.settle();
            return;
        };
        self.mic_error = None;
        let id = self.next_turn;
        self.next_turn += 1;
        let endpointer = (source != Source::Talk).then(|| {
            Endpointer::new(EndpointConfig {
                settle_ms: if source == Source::Wake {
                    WAKE_SETTLE_MS
                } else {
                    0
                },
                ..EndpointConfig::default()
            })
        });
        self.turn = Some(Turn {
            id,
            source,
            recognizer,
            endpointer,
            samples: Vec::new(),
            frames: 0,
            follow_up,
        });
        self.source = Some(source);
        self.armed_for_talk = false;
        log::info!(
            "voice: turn {id} ({source:?}) started, {} seed frames",
            self.preroll.len()
        );
        if source != Source::Test {
            self.deps.out.show_overlay();
        }
        self.reconcile();
        if self.mic.is_none() {
            self.drop_turn();
            self.settle();
            return;
        }
        let seed: Vec<Vec<i16>> = self.preroll.drain(..).collect();
        let lag_frames = (WAKE_LAG_MS / FRAME_MS) as usize;
        let total = seed.len();
        for (index, frame) in seed.iter().enumerate() {
            let endpoint = source != Source::Talk && index + lag_frames >= total;
            if !endpoint {
                if let Some(endpointer) = self.turn.as_mut().and_then(|t| t.endpointer.as_mut()) {
                    endpointer.calibrate(frame);
                }
            }
            self.feed_turn(frame, endpoint);
        }
        self.phase = Phase::Listening;
        self.publish();
    }

    fn drop_turn(&mut self) {
        if let Some(mut turn) = self.turn.take() {
            if let Recognizer::Server(stt) = &mut turn.recognizer {
                stt.cancel();
            }
        }
    }

    fn feed_turn(&mut self, frame: &[i16], endpoint: bool) -> Option<Endpoint> {
        let keep = self.settings.keep_recordings;
        let turn = self.turn.as_mut()?;
        turn.frames += 1;
        if keep {
            turn.samples.extend_from_slice(frame);
        }
        let mut partial = None;
        match &mut turn.recognizer {
            Recognizer::Local(Some(session)) => partial = session.push(frame),
            Recognizer::Local(None) => {}
            Recognizer::Server(stt) => {
                if let Err(error) = stt.push(frame) {
                    let source = turn.source;
                    self.notice("offline", error, Some(source));
                    self.drop_turn();
                    self.settle();
                    return None;
                }
            }
        }
        let (id, source) = (turn.id, turn.source);
        let held_too_long = turn.source == Source::Talk
            && turn.frames as u32 * FRAME_MS >= EndpointConfig::default().max_ms;
        let verdict = if held_too_long {
            Some(Endpoint::TooLong)
        } else if endpoint {
            turn.endpointer.as_mut().map(|e| e.feed(frame))
        } else {
            None
        };
        if let Some(text) = partial {
            let text = self.spoken_text(source, &text);
            if !text.is_empty() {
                self.deps.out.event(Event::Partial {
                    turn: id,
                    text,
                    source,
                });
            }
        }
        verdict
    }

    fn on_frame(&mut self, frame: Vec<i16>) {
        let now = Instant::now();
        let level = meter(rms(&frame));
        let listening = self.turn.is_some() || self.meter_users > 0 || self.armed_for_talk;
        if listening && now.duration_since(self.last_level) >= LEVEL_EVERY {
            self.last_level = now;
            self.deps.out.event(Event::Level {
                level,
                speaking: false,
            });
        }
        if self.turn.is_some() {
            if let Some(verdict) = self.feed_turn(&frame, true) {
                match verdict {
                    Endpoint::Ended | Endpoint::TooLong => self.end_turn(),
                    Endpoint::NoSpeech => {
                        let source = self.turn.as_ref().map(|t| t.source);
                        let follow_up = self.turn.as_ref().is_some_and(|t| t.follow_up);
                        self.drop_turn();
                        if follow_up {
                            self.follow.close();
                        } else {
                            self.notice("no_speech", "I did not hear anything.", source);
                        }
                        self.settle();
                    }
                    _ => {}
                }
            }
            return;
        }
        if self.armed_for_talk {
            self.preroll.push_back(frame);
            while self.preroll.len() > PREROLL_FRAMES {
                self.preroll.pop_front();
            }
            return;
        }
        if self.pending.is_some() {
            return;
        }
        if self.follow.is_open() {
            self.feed_follow_up(frame);
            return;
        }
        self.feed_wake(frame);
    }

    fn feed_wake(&mut self, frame: Vec<i16>) {
        if !self.wake_active() {
            return;
        }
        self.history.push_back(frame.clone());
        while self.history.len() > HISTORY_FRAMES {
            self.history.pop_front();
        }
        if self.wake_check.is_some() {
            return;
        }
        let continuous = self.wake.as_ref().is_some_and(|wake| wake.continuous());
        let reading = if continuous {
            let Some(wake) = self.wake.as_mut() else {
                return;
            };
            wake.read(&frame)
        } else {
            if !self.gate.pass(&frame) {
                self.lookback.push_back(frame);
                while self.lookback.len() > LOOKBACK_FRAMES {
                    self.lookback.pop_front();
                }
                return;
            }
            let mut hit = false;
            let backlog: Vec<Vec<i16>> = self.lookback.drain(..).collect();
            if let Some(wake) = self.wake.as_mut() {
                for old in &backlog {
                    hit |= wake.feed(old);
                }
                hit |= wake.feed(&frame);
            }
            Reading {
                grade: if hit {
                    Grade::Confident(1.0)
                } else {
                    Grade::None
                },
                score: None,
            }
        };
        if let Some(score) = reading.score {
            self.publish_score(score);
        }
        match reading.grade {
            Grade::None => {}
            Grade::Confident(score) => self.wake_heard(score, "confident", None),
            Grade::Borderline(score) => self.check_borderline(score),
        }
    }

    fn publish_score(&self, score: f32) {
        if self.wake_test == 0 {
            return;
        }
        let Some(thresholds) = self.wake.as_ref().and_then(|wake| wake.thresholds()) else {
            return;
        };
        self.deps.out.event(Event::WakeScore {
            score,
            low: thresholds.low,
            high: thresholds.high,
        });
    }

    fn borderline_floor(&self) -> f32 {
        self.wake
            .as_ref()
            .and_then(|wake| wake.thresholds())
            .map_or(0.5, |t| (t.low + t.high) / 2.0)
    }

    fn can_verify(&self) -> bool {
        self.settings.wake_verify
            && self.settings.location == Location::Local
            && self.deps.engines.stt_installed(&self.settings.local_stt)
    }

    fn check_borderline(&mut self, score: f32) {
        if !self.can_verify() {
            self.settle_borderline(score);
            return;
        }
        let mut samples: Vec<i16> = Vec::with_capacity(self.history.len() * FRAME_SAMPLES);
        for frame in &self.history {
            samples.extend_from_slice(frame);
        }
        let session = self.deps.engines.stt_session(
            &self.settings.local_stt,
            self.settings.language.as_deref(),
            self.language,
        );
        let Ok(mut session) = session else {
            self.settle_borderline(score);
            return;
        };
        let id = self.next_check;
        self.next_check += 1;
        self.wake_check = Some(WakeCheck {
            id,
            started: Instant::now(),
        });
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            for chunk in samples.chunks(FRAME_SAMPLES) {
                session.push(chunk);
            }
            let result = session.finish();
            let _ = tx.send(Msg::WakeChecked { id, score, result });
        });
    }

    fn settle_borderline(&mut self, score: f32) {
        if score >= self.borderline_floor() {
            self.wake_heard(score, "unverified", None);
        } else {
            self.wake_rejected(score, None);
        }
    }

    fn on_wake_checked(&mut self, id: u64, score: f32, result: Result<String, String>) {
        if self.wake_check.as_ref().map(|c| c.id) != Some(id) {
            return;
        }
        let started = self.wake_check.take().map(|c| c.started);
        if !self.wake_active() {
            return;
        }
        match result {
            Ok(text) => {
                log::info!(
                    "voice: wake check heard \"{}\" after {} ms",
                    text.trim(),
                    started.map_or(0, |at| at.elapsed().as_millis())
                );
                if heard_wake_word(&text) {
                    self.wake_heard(score, "verified", Some(text));
                } else {
                    self.wake_rejected(score, Some(text));
                }
            }
            Err(error) => {
                log::warn!("voice: wake check failed: {error}");
                self.settle_borderline(score);
            }
        }
    }

    fn wake_rejected(&self, score: f32, heard: Option<String>) {
        log::info!("voice: wake word rejected (score {score:.2})");
        if self.wake_test > 0 {
            self.deps.out.event(Event::WakeHeard {
                score,
                outcome: "rejected".into(),
                heard,
            });
        }
    }

    fn wake_heard(&mut self, score: f32, how: &str, heard: Option<String>) {
        log::info!("voice: wake word heard ({how}, score {score:.2})");
        if self.wake_test > 0 {
            self.deps.out.event(Event::WakeHeard {
                score,
                outcome: how.into(),
                heard,
            });
            return;
        }
        self.gate = Gate::default();
        let keep = ((WAKE_SEED_MS / FRAME_MS) as usize).min(self.history.len());
        let skip = self.history.len() - keep;
        self.preroll = self.history.iter().skip(skip).cloned().collect();
        self.begin_turn(Source::Wake);
    }

    fn feed_follow_up(&mut self, frame: Vec<i16>) {
        let now = Instant::now();
        if self.expire_follow_up(now) {
            return;
        }
        if !self.follow.listening(now) {
            return;
        }
        self.history.push_back(frame.clone());
        while self.history.len() > HISTORY_FRAMES {
            self.history.pop_front();
        }
        let loud = self.gate.above(&frame);
        if !self.follow.hear(now, loud) {
            return;
        }
        let keep = FOLLOW_UP_SEED_FRAMES.min(self.history.len());
        let skip = self.history.len() - keep;
        self.preroll = self.history.iter().skip(skip).cloned().collect();
        self.follow.begin();
        self.gate = Gate::default();
        log::info!("voice: follow-up heard");
        self.begin_turn(Source::Wake);
    }

    fn follow_config(&self) -> followup::Config {
        followup::Config {
            enabled: self.settings.follow_up,
            window: self
                .follow_window
                .unwrap_or_else(|| Duration::from_secs_f32(self.settings.follow_up_secs)),
            holdoff: self.follow_holdoff,
            chain: self.settings.follow_up_chain,
            mode: self.settings.follow_up_mode,
        }
    }

    fn expects_reply(&self) -> bool {
        self.reply_expects
            .unwrap_or_else(|| followup::asks_question(&self.reply_text))
    }

    fn reset_reply(&mut self) {
        self.reply_text.clear();
        self.reply_expects = None;
        self.reply_done = false;
    }

    fn on_reply_expects(&mut self, expects: bool) {
        self.reply_expects = Some(expects);
        if self.speech.is_some() || !self.reply_done {
            return;
        }
        if expects {
            if !self.follow.is_open() {
                self.open_follow_up();
                self.settle();
            }
        } else if self.follow.is_open() {
            self.follow.close();
            self.settle();
        }
    }

    fn open_follow_up(&mut self) {
        if self.speech.is_some() || self.turn.is_some() || self.pending.is_some() || self.paused {
            return;
        }
        let config = self.follow_config();
        let question = self.expects_reply();
        let now = Instant::now();
        if let Some(reason) = self.follow.refusal(now, &config, question) {
            log::debug!("voice: follow-up window refused: {reason}");
            return;
        }
        if self.follow.open(now, &config, question) {
            self.gate = Gate::default();
            self.lookback.clear();
            self.history.clear();
            self.preroll.clear();
            if let Some(wake) = self.wake.as_mut() {
                wake.reset();
            }
            log::info!("voice: listening for a follow-up");
        }
    }

    fn end_talk(&mut self) {
        let talking = self
            .turn
            .as_ref()
            .is_some_and(|turn| turn.source == Source::Talk);
        if talking {
            self.end_turn();
        } else {
            self.disarm();
        }
    }

    fn end_turn(&mut self) {
        let Some(mut turn) = self.turn.take() else {
            return;
        };
        let now = Instant::now();
        log::info!(
            "voice: turn {} ({:?}) ended after {} frames",
            turn.id,
            turn.source,
            turn.frames
        );
        if self.settings.keep_recordings && !turn.samples.is_empty() {
            self.deps.out.recording(std::mem::take(&mut turn.samples));
        }
        let mut pending = Pending {
            id: turn.id,
            source: turn.source,
            follow_up: turn.follow_up,
            request_id: None,
            ended: now,
            deadline: now + FINAL_TIMEOUT,
        };
        match turn.recognizer {
            Recognizer::Local(session) => {
                if let Some(mut session) = session {
                    let tx = self.tx.clone();
                    let id = turn.id;
                    std::thread::spawn(move || {
                        let result = session.finish();
                        let language = session.language();
                        let _ = tx.send(Msg::Transcribed {
                            turn: id,
                            result,
                            language,
                        });
                    });
                }
            }
            Recognizer::Server(mut stt) => {
                if let Err(error) = stt.finish() {
                    self.notice("offline", error, Some(turn.source));
                    self.settle();
                    return;
                }
                pending.request_id = Some(stt.request_id.clone());
            }
        }
        self.pending = Some(pending);
        self.settle();
    }

    fn on_transcribed(
        &mut self,
        turn: u64,
        result: Result<String, String>,
        language: Option<Lang>,
    ) {
        if self.pending.as_ref().map(|p| p.id) != Some(turn) {
            return;
        }
        match result {
            Ok(text) => self.deliver(text, language),
            Err(error) => {
                let source = self.pending.take().map(|p| p.source);
                self.notice("stt_failed", error, source);
                self.settle();
            }
        }
    }

    fn spoken_text(&self, source: Source, text: &str) -> String {
        if source == Source::Wake {
            wakephrase::strip(text, &self.settings.wake_phrase)
        } else {
            text.trim().to_string()
        }
    }

    fn deliver(&mut self, text: String, heard: Option<Lang>) {
        let Some(pending) = self.pending.take() else {
            return;
        };
        let text = self.spoken_text(pending.source, &text);
        let dropped = pending.follow_up && !followup::worth_sending(&text, self.expects_reply());
        if text.is_empty() || dropped {
            if pending.follow_up {
                log::info!("voice: follow-up dropped ({} chars)", text.len());
                self.follow.close();
            } else {
                self.notice("no_speech", "I did not catch that.", Some(pending.source));
            }
        } else {
            let latency_ms = pending.ended.elapsed().as_millis() as u64;
            let language = lang::resolve(heard.or_else(|| lang::detect(&text)), self.language);
            self.language = language;
            self.warm_voice(language);
            log::info!(
                "voice: end of speech to text {latency_ms} ms ({:?}, {:?}, {})",
                self.settings.location,
                pending.source,
                language.code()
            );
            self.deps.out.event(Event::Final {
                turn: pending.id,
                text,
                source: pending.source,
                latency_ms,
                language,
            });
        }
        self.settle();
    }

    fn cancel(&mut self) {
        self.follow.close();
        self.wake_check = None;
        let had = self.turn.is_some() || self.pending.is_some() || self.speech.is_some();
        self.drop_turn();
        self.pending = None;
        self.armed_for_talk = false;
        self.preroll.clear();
        if self.speech.is_some() {
            self.stop_speaking();
        }
        if had {
            self.notice("cancelled", "Cancelled.", None);
        }
        self.settle();
    }

    fn on_server(&mut self, message: ServerMsg) {
        match message {
            ServerMsg::SttPartial { request_id, text } => {
                let active = self.turn.as_ref().and_then(|turn| match &turn.recognizer {
                    Recognizer::Server(stt) if stt.request_id == request_id => {
                        Some((turn.id, turn.source))
                    }
                    _ => None,
                });
                let waiting = self
                    .pending
                    .as_ref()
                    .filter(|p| p.request_id.as_deref() == Some(request_id.as_str()))
                    .map(|p| (p.id, p.source));
                if let Some((turn, source)) = active.or(waiting) {
                    let text = self.spoken_text(source, &text);
                    if !text.is_empty() {
                        self.deps.out.event(Event::Partial { turn, text, source });
                    }
                }
            }
            ServerMsg::SttFinal { request_id, text } => {
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|p| p.request_id.as_deref() == Some(request_id.as_str()))
                {
                    self.deliver(text, None);
                }
            }
            ServerMsg::TtsStart {
                request_id,
                sample_rate,
                ..
            } => self.on_tts_start(request_id, sample_rate),
            ServerMsg::TtsEnd {
                request_id,
                cancelled,
                error,
            } => {
                let matches = matches!(
                    self.speech.as_ref().map(|s| &s.kind),
                    Some(SpeakKind::Server { request_id: id, .. }) if *id == request_id
                );
                if matches {
                    if let Some(error) = error {
                        self.notice("tts_failed", error, None);
                    }
                    if cancelled {
                        self.stop_speaking();
                    } else if let Some(speaker) = &self.speaker {
                        speaker.finish();
                    }
                }
            }
            ServerMsg::Error {
                request_id,
                code,
                message,
            } => self.on_server_error(request_id, code, message),
        }
    }

    fn on_server_error(&mut self, request_id: Option<String>, code: String, message: String) {
        let Some(request_id) = request_id else {
            return;
        };
        let stt_turn = self.turn.as_ref().is_some_and(
            |turn| matches!(&turn.recognizer, Recognizer::Server(stt) if stt.request_id == request_id),
        );
        if stt_turn {
            let source = self.turn.as_ref().map(|t| t.source);
            self.turn = None;
            self.notice(&code.to_lowercase(), message, source);
            self.settle();
            return;
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.request_id.as_deref() == Some(request_id.as_str()))
        {
            let source = self.pending.take().map(|p| p.source);
            self.notice(&code.to_lowercase(), message, source);
            self.settle();
            return;
        }
        let tts = matches!(
            self.speech.as_ref().map(|s| &s.kind),
            Some(SpeakKind::Server { request_id: id, .. }) if *id == request_id
        );
        if tts {
            self.notice(&code.to_lowercase(), message, None);
            self.stop_speaking();
        }
    }

    fn open_speaker(&mut self) -> Option<Arc<dyn Speaker>> {
        if let Some(speaker) = &self.speaker {
            return Some(speaker.clone());
        }
        self.speaker_generation += 1;
        let generation = self.speaker_generation;
        let tx = self.tx.clone();
        let errors: ErrorSink = Arc::new(move |error| {
            let _ = tx.send(Msg::SpeakerFailed { generation, error });
        });
        match self
            .deps
            .hw
            .open_speaker(self.settings.output_device.as_deref(), errors)
        {
            Ok(speaker) => {
                self.speaker = Some(speaker.clone());
                Some(speaker)
            }
            Err(error) => {
                self.notice("speaker_failed", error.message(), None);
                None
            }
        }
    }

    fn on_tts_start(&mut self, request_id: String, sample_rate: u32) {
        let known = matches!(
            self.speech.as_ref().map(|s| &s.kind),
            Some(SpeakKind::Server { request_id: id, .. }) if *id == request_id
        );
        if !known && self.turn.is_some() {
            return;
        }
        let started = if known {
            self.speech.as_ref().map(|s| s.started)
        } else {
            None
        };
        if !known && self.speech.is_some() {
            self.stop_speaking();
        }
        let Some(speaker) = self.open_speaker() else {
            return;
        };
        self.follow.pause();
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let tx = self.tx.clone();
        speaker.begin(Arc::new(move || {
            let _ = tx.send(Msg::PlaybackDone(generation));
        }));
        self.speech = Some(Speech {
            generation,
            kind: SpeakKind::Server {
                request_id,
                rate: Some(sample_rate),
            },
            started: started.unwrap_or_else(Instant::now),
            first_audio: false,
        });
        self.speaker_last_used = Instant::now();
        self.settle();
    }

    fn on_server_audio(&mut self, request_id: &str, pcm: &[u8]) {
        let rate = match self.speech.as_ref().map(|s| &s.kind) {
            Some(SpeakKind::Server {
                request_id: id,
                rate: Some(rate),
            }) if id == request_id => *rate,
            _ => return,
        };
        let Some(speaker) = self.speaker.clone() else {
            return;
        };
        let samples = i16_to_f32(&pcm_from_bytes(pcm));
        speaker.push(&samples, rate);
        self.speaker_last_used = Instant::now();
        let mut first = None;
        if let Some(speech) = self.speech.as_mut() {
            if !speech.first_audio {
                speech.first_audio = true;
                first = Some((
                    speech.generation,
                    speech.started.elapsed().as_millis() as u64,
                ));
            }
        }
        if let Some((generation, ms)) = first {
            self.on_first_audio(generation, ms);
        }
    }

    fn on_first_audio(&mut self, generation: u64, ms: u64) {
        let Some(speech) = self.speech.as_mut() else {
            return;
        };
        if speech.generation != generation {
            return;
        }
        speech.first_audio = true;
        log::info!(
            "voice: reply to first audio {ms} ms ({:?})",
            self.settings.location
        );
        self.deps.out.event(Event::Spoke {
            first_audio_ms: ms,
            location: self.settings.location,
        });
    }

    fn speak(&mut self, text: &str, language: Option<Lang>) {
        let spoken = sentence::spoken(text);
        log::info!(
            "voice: speak request, {} chars, {:?}, listening: {}",
            spoken.len(),
            self.settings.location,
            self.turn.is_some()
        );
        if spoken.trim().is_empty() {
            return;
        }
        if self.turn.is_some() {
            return;
        }
        if self.speech.is_some() {
            self.stop_speaking();
        }
        self.speak_retries = 0;
        self.follow.pause();
        self.reply_done = false;
        let lang = match language {
            Some(lang) => {
                self.language = lang;
                lang
            }
            None => lang::resolve(lang::detect(&spoken), self.language),
        };
        self.reply_lang = lang;
        match self.settings.location {
            Location::Local => self.speak_local(spoken, lang),
            Location::Server => self.speak_server(spoken, lang),
        }
    }

    fn speak_more(&mut self, text: &str, language: Option<Lang>) {
        let spoken = sentence::spoken(text);
        if spoken.trim().is_empty() || self.turn.is_some() {
            return;
        }
        let local = matches!(
            self.speech.as_ref().map(|s| &s.kind),
            Some(SpeakKind::Local)
        );
        self.reply_text.push(' ');
        self.reply_text.push_str(&spoken);
        if self.speech.is_none() {
            self.speak(text, language);
            return;
        }
        log::info!("voice: speak more, {} chars", spoken.len());
        if local {
            let pieces = sentence::pieces(&spoken, SPEAK_CHARS);
            if self.queue.as_ref().is_some_and(|queue| queue.push(pieces)) {
                return;
            }
        }
        self.later.push(spoken);
    }

    fn speak_local(&mut self, text: String, lang: Lang) {
        self.last_text = Some(text.clone());
        let engines = self.deps.engines.clone();
        let (id, voice) = match choice::pick(&self.settings, lang, |id| engines.tts_installed(id)) {
            Pick::Ready(chosen) => (chosen.model, chosen.voice),
            Pick::Missing(fallback) => {
                self.language_model_notice();
                (fallback.model, fallback.voice)
            }
        };
        if !self.deps.engines.tts_installed(&id) {
            self.notice(
                "model_missing",
                "Download a voice in Settings, Voice, or switch to the server.",
                None,
            );
            return;
        }
        let Some(speaker) = self.open_speaker() else {
            return;
        };
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let tx = self.tx.clone();
        speaker.begin(Arc::new(move || {
            let _ = tx.send(Msg::PlaybackDone(generation));
        }));
        let started = Instant::now();
        let queue = SpeechQueue::new(sentence::pieces(&text, SPEAK_CHARS));
        self.queue = Some(queue.clone());
        self.speech = Some(Speech {
            generation,
            kind: SpeakKind::Local,
            started,
            first_audio: false,
        });
        self.speaker_last_used = started;
        let device = self.settings.speech_device;
        let current = self.generation.clone();
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            let mut first = true;
            while let Some(piece) = queue.next() {
                if current.load(Ordering::SeqCst) != generation {
                    return;
                }
                let produced = engines.synth(&SynthJob {
                    id: &id,
                    text: &piece,
                    voice,
                    device,
                    lang,
                });
                if let Some(note) = engines.take_note() {
                    let _ = tx.send(Msg::EngineNote(note));
                }
                match produced {
                    Ok((samples, rate)) => {
                        if current.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        speaker.push(&samples, rate);
                        if first {
                            first = false;
                            let _ = tx.send(Msg::FirstAudio {
                                generation,
                                ms: started.elapsed().as_millis() as u64,
                            });
                        }
                    }
                    Err(_) => break,
                }
            }
            if current.load(Ordering::SeqCst) == generation {
                speaker.finish();
            }
        });
        self.settle();
    }

    fn speak_server(&mut self, text: String, lang: Lang) {
        let Some(transport) = (self.deps.transport)() else {
            self.notice("offline", "Jarvis is not connected to the server.", None);
            return;
        };
        let options = TtsOptions {
            engine: self.settings.server_tts_engine.clone(),
            voice: self.settings.server_tts_voice.clone(),
            language: Some(lang.code().to_string()),
        };
        match server::tts_request(transport.as_ref(), &text, &options) {
            Ok(request_id) => {
                let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
                self.speech = Some(Speech {
                    generation,
                    kind: SpeakKind::Server {
                        request_id,
                        rate: None,
                    },
                    started: Instant::now(),
                    first_audio: false,
                });
                self.speaker_last_used = Instant::now();
                self.settle();
            }
            Err(error) => self.notice("offline", error, None),
        }
    }

    fn stop_speaking(&mut self) {
        let Some(speech) = self.speech.take() else {
            return;
        };
        log::info!("voice: speech stopped");
        self.queue = None;
        self.later.clear();
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(speaker) = &self.speaker {
            speaker.stop();
        }
        if let SpeakKind::Server { request_id, .. } = speech.kind {
            if let Some(transport) = (self.deps.transport)() {
                server::tts_cancel(transport.as_ref(), &request_id);
            }
        }
        self.deps.out.event(Event::Level {
            level: 0.0,
            speaking: true,
        });
        self.settle();
    }

    fn on_playback_done(&mut self, generation: u64) {
        if self.speech.as_ref().map(|s| s.generation) != Some(generation) {
            return;
        }
        self.speech = None;
        self.queue = None;
        log::info!("voice: playback finished");
        self.deps.out.event(Event::Level {
            level: 0.0,
            speaking: true,
        });
        if !self.later.is_empty() {
            let next = std::mem::take(&mut self.later).join(" ");
            self.speak(&next, Some(self.reply_lang));
            return;
        }
        self.reply_done = true;
        self.open_follow_up();
        self.settle();
    }

    fn expire_follow_up(&mut self, now: Instant) -> bool {
        if !self.follow.expired(now) {
            return false;
        }
        log::info!("voice: follow-up window closed");
        self.follow.close();
        if let Some(wake) = self.wake.as_mut() {
            wake.reset();
        }
        self.settle();
        true
    }

    fn tick(&mut self) {
        let now = Instant::now();
        if self.speech.is_some() {
            if let Some(speaker) = &self.speaker {
                self.deps.out.event(Event::Level {
                    level: speaker.level(),
                    speaking: true,
                });
            }
        } else if self.speaker.is_some()
            && now.duration_since(self.speaker_last_used) > SPEAKER_IDLE
        {
            self.speaker = None;
        }
        self.expire_follow_up(now);
        let stale = self
            .wake_check
            .as_ref()
            .is_some_and(|c| now.duration_since(c.started) > WAKE_CHECK_TIMEOUT);
        if stale {
            self.wake_check = None;
        }
        let timed_out = self.pending.as_ref().is_some_and(|p| now >= p.deadline);
        if timed_out {
            let source = self.pending.take().map(|p| p.source);
            self.notice("stt_timeout", "Speech to text took too long.", source);
            self.settle();
        }
    }
}

#[cfg(test)]
mod tests;
