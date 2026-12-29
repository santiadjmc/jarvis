use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

use crate::connection::LinkState;
use crate::fanout::Tap;
use crate::hotkey::{HotkeyEvent, Phase as KeyPhase};
use crate::overlay;
use crate::service::HotkeyService;
use crate::state::AppState;
use crate::tray;

use super::capture::{AudioError, Capture, ErrorSink, FrameSink};
use super::choice;
use super::controller::{
    Controller, Deps, Engines, Event, Hardware, Mic, Msg, Out, Speaker, StateInfo, SynthJob,
    TransportSource, WakeDetector,
};
use super::espeak;
use super::gpu::{self, Choice};
use super::lang::Lang;
use super::local::{self, SttEngine, Transcribe, TtsEngine, Wake};
use super::models::{self, ModelStore, Voicing};
use super::pcm::wav_bytes;
use super::playback::{DrainSink, Player};
use super::router::{Armed, PressAction, SummonRouter, TalkRouter};
use super::server::{self, ServerMsg, Transport};
use super::settings::{self, SpeechDevice, VoiceSettings};
use super::wake::{heard_wake_word, Grade, Reading, Thresholds, Trigger};

pub const EVENT: &str = "jarvis://voice";
pub const MODEL_EVENT: &str = "jarvis://voice-model";
pub const PLACEHOLDER_TALK: &str = "Ctrl+Alt+T";

pub struct TalkService(pub HotkeyService);

struct CaptureMic(#[allow(dead_code)] Capture);

impl Mic for CaptureMic {}

struct PlayerSpeaker(Player);

impl Speaker for PlayerSpeaker {
    fn begin(&self, on_drain: DrainSink) {
        self.0.begin(on_drain);
    }
    fn push(&self, samples: &[f32], rate: u32) {
        self.0.push(samples, rate);
    }
    fn finish(&self) {
        self.0.finish();
    }
    fn stop(&self) {
        self.0.stop();
    }
    fn level(&self) -> f32 {
        self.0.level()
    }
    fn drained(&self) -> bool {
        self.0.drained()
    }
}

struct RealHardware;

impl Hardware for RealHardware {
    fn open_mic(
        &self,
        device: Option<&str>,
        frames: FrameSink,
        errors: ErrorSink,
    ) -> Result<Box<dyn Mic>, AudioError> {
        Capture::start(device, frames, errors).map(|capture| Box::new(CaptureMic(capture)) as _)
    }

    fn open_speaker(
        &self,
        device: Option<&str>,
        errors: ErrorSink,
    ) -> Result<Arc<dyn Speaker>, AudioError> {
        Player::start(device, errors).map(|player| Arc::new(PlayerSpeaker(player)) as _)
    }
}

struct RealWake {
    wake: Arc<Wake>,
    session: local::WakeSession,
}

impl WakeDetector for RealWake {
    fn feed(&mut self, frame: &[i16]) -> bool {
        self.wake.feed(&mut self.session, frame)
    }
}

#[cfg(target_os = "linux")]
struct NeuralWake {
    pipeline: super::oww::Pipeline,
    trigger: Trigger,
}

#[cfg(target_os = "linux")]
impl WakeDetector for NeuralWake {
    fn feed(&mut self, frame: &[i16]) -> bool {
        self.read(frame).grade != Grade::None
    }

    fn read(&mut self, frame: &[i16]) -> Reading {
        let mut reading = Reading {
            grade: Grade::None,
            score: None,
        };
        for score in self.pipeline.feed(frame) {
            reading.score = Some(reading.score.map_or(score, |best: f32| best.max(score)));
            let grade = self.trigger.push(score);
            if grade != Grade::None {
                reading.grade = grade;
            }
        }
        reading
    }

    fn continuous(&self) -> bool {
        true
    }

    fn thresholds(&self) -> Option<Thresholds> {
        Some(self.trigger.thresholds())
    }

    fn reset(&mut self) {
        self.pipeline.reset();
        self.trigger.reset();
    }
}

type Slot<T> = Mutex<Option<(String, T)>>;
type TtsKey = (String, Option<Voicing>);

const CPU_TTS_SLOTS: usize = 2;
const RELEASE_WAIT: Duration = Duration::from_secs(4);

struct Caches {
    store: Arc<ModelStore>,
    stt: Slot<SttEngine>,
    tts: Mutex<Vec<(TtsKey, Arc<TtsEngine>)>>,
    wake: Mutex<Option<Arc<Wake>>>,
    #[cfg(target_os = "linux")]
    neural: Mutex<Option<Arc<super::oww::OwwModels>>>,
    warming: AtomicBool,
    note: Mutex<Option<String>>,
}

pub struct RealEngines(Arc<Caches>);

fn wait_released<T>(items: impl IntoIterator<Item = Arc<T>>, wait: Duration) {
    let deadline = std::time::Instant::now() + wait;
    for item in items {
        while Arc::strong_count(&item) > 1 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        drop(item);
    }
}

fn voicing_for(id: &str, lang: Lang, voice: i32) -> Option<Voicing> {
    let spec = models::spec(id)?;
    (spec.languages.len() > 1).then(|| {
        let name = usize::try_from(voice)
            .ok()
            .and_then(|index| spec.voices.get(index).copied())
            .unwrap_or("");
        models::voicing(lang, name)
    })
}

impl Caches {
    fn stt_engine(&self, id: &str, language: Option<&str>) -> Result<SttEngine, String> {
        let key = format!("{id}:{}", language.unwrap_or(""));
        let mut slot = self.stt.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((loaded, engine)) = slot.as_ref() {
            if *loaded == key {
                return Ok(engine.clone());
            }
        }
        let spec = models::spec(id).ok_or("unknown speech model")?;
        let engine = local::load_stt(spec, &self.store.dir(id), language)?;
        *slot = Some((key, engine.clone()));
        Ok(engine)
    }

    fn say(&self, note: impl Into<String>) {
        *self.note.lock().unwrap_or_else(|e| e.into_inner()) = Some(note.into());
    }

    fn tts_engine(
        &self,
        id: &str,
        device: SpeechDevice,
        voicing: Option<Voicing>,
    ) -> Result<Arc<TtsEngine>, String> {
        let key = (id.to_string(), voicing);
        let mut slots = self.tts.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(index) = slots
            .iter()
            .position(|(held, engine)| *held == key && engine.device == device)
        {
            let found = slots.remove(index);
            let engine = found.1.clone();
            slots.push(found);
            return Ok(engine);
        }
        let spec = models::spec(id).ok_or("unknown voice")?;
        let dir = self.store.dir(id);
        let data = espeak::shared(self.store.root(), &dir)?;
        let started = std::time::Instant::now();
        let engine = match gpu::choose(device, self.store.root()) {
            Choice::Cpu(note) => {
                if let Some(note) = note {
                    self.say(note);
                }
                local::load_tts(spec, &dir, "cpu", device, voicing, &data)?
            }
            Choice::Gpu => {
                wait_released(slots.drain(..).map(|(_, engine)| engine), RELEASE_WAIT);
                self.load_on_gpu(spec, &dir, device, voicing, &data)?
            }
        };
        log::info!(
            "voice: speech runs on {} for {id} ({voicing:?}), loaded in {} ms",
            engine.provider,
            started.elapsed().as_millis()
        );
        let engine = Arc::new(engine);
        slots.retain(|(held, _)| *held != key);
        slots.push((key, engine.clone()));
        while slots.len() > CPU_TTS_SLOTS {
            slots.remove(0);
        }
        Ok(engine)
    }

    fn load_on_gpu(
        &self,
        spec: &models::Spec,
        dir: &std::path::Path,
        device: SpeechDevice,
        voicing: Option<Voicing>,
        data: &std::path::Path,
    ) -> Result<TtsEngine, String> {
        gpu::mark_pending(self.store.root());
        let loaded = local::load_tts(spec, dir, "cuda", device, voicing, data).and_then(|engine| {
            engine
                .synth("Ready.", 0, 1.0)
                .map(|_| engine)
                .ok_or_else(|| "the GPU could not run the voice".to_string())
        });
        gpu::clear_pending(self.store.root());
        match loaded {
            Ok(engine) => Ok(engine),
            Err(error) => {
                log::warn!("voice: GPU speech failed ({error}), using the CPU");
                self.say("GPU speech could not start, so the CPU is speaking.");
                local::load_tts(spec, dir, "cpu", device, voicing, data)
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn neural_models(&self) -> Result<Arc<super::oww::OwwModels>, String> {
        let mut slot = self.neural.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(models) = slot.as_ref() {
            return Ok(models.clone());
        }
        let models = Arc::new(super::oww::OwwModels::load(
            &self.store.dir(models::OWW_ID),
        )?);
        *slot = Some(models.clone());
        Ok(models)
    }

    fn neural_ready(&self, settings: &VoiceSettings) -> bool {
        cfg!(target_os = "linux")
            && settings.wake_engine == settings::WakeEngine::Neural
            && self.store.is_installed(models::OWW_ID)
            && heard_wake_word(&settings.wake_phrase)
    }

    fn wake_engine(&self) -> Result<Arc<Wake>, String> {
        let mut slot = self.wake.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(wake) = slot.as_ref() {
            return Ok(wake.clone());
        }
        let wake = Arc::new(local::load_wake(&self.store.dir("kws-zipformer"))?);
        *slot = Some(wake.clone());
        Ok(wake)
    }
}

impl RealEngines {
    pub fn new(store: Arc<ModelStore>) -> Self {
        Self(Arc::new(Caches {
            store,
            stt: Mutex::new(None),
            tts: Mutex::new(Vec::new()),
            wake: Mutex::new(None),
            #[cfg(target_os = "linux")]
            neural: Mutex::new(None),
            warming: AtomicBool::new(false),
            note: Mutex::new(None),
        }))
    }

    pub fn wake_supports(&self, phrase: &str) -> Option<bool> {
        if cfg!(target_os = "linux")
            && self.0.store.is_installed(models::OWW_ID)
            && heard_wake_word(phrase)
        {
            return Some(true);
        }
        if !self.0.store.is_installed("kws-zipformer") {
            return None;
        }
        self.0.wake_engine().ok().map(|wake| wake.supports(phrase))
    }

    pub fn forget(&self, id: &str) {
        let mut stt = self.0.stt.lock().unwrap_or_else(|e| e.into_inner());
        if stt
            .as_ref()
            .is_some_and(|(loaded, _)| loaded.split(':').next() == Some(id))
        {
            *stt = None;
        }
        drop(stt);
        let mut tts = self.0.tts.lock().unwrap_or_else(|e| e.into_inner());
        let (gone, kept): (Vec<_>, Vec<_>) =
            tts.drain(..).partition(|((loaded, _), _)| loaded == id);
        *tts = kept;
        drop(tts);
        wait_released(gone.into_iter().map(|(_, engine)| engine), RELEASE_WAIT);
        if id == "kws-zipformer" {
            *self.0.wake.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        #[cfg(target_os = "linux")]
        if id == models::OWW_ID {
            *self.0.neural.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }
}

impl Engines for RealEngines {
    fn stt_installed(&self, id: &str) -> bool {
        self.0.store.is_installed(id)
    }

    fn stt_session(
        &self,
        id: &str,
        language: Option<&str>,
        previous: Lang,
    ) -> Result<Box<dyn Transcribe>, String> {
        Ok(self.0.stt_engine(id, language)?.session(previous))
    }

    fn tts_installed(&self, id: &str) -> bool {
        self.0.store.is_installed(id)
    }

    fn take_note(&self) -> Option<String> {
        self.0.note.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    fn synth(&self, job: &SynthJob<'_>) -> Result<(Vec<f32>, u32), String> {
        let voicing = voicing_for(job.id, job.lang, job.voice);
        let engine = self.0.tts_engine(job.id, job.device, voicing)?;
        engine
            .synth(job.text, job.voice, 1.0)
            .map(|samples| (samples, engine.sample_rate))
            .ok_or_else(|| "the voice could not speak that".to_string())
    }

    fn warm(&self, job: &SynthJob<'_>) {
        let voicing = voicing_for(job.id, job.lang, job.voice);
        let caches = self.0.clone();
        let id = job.id.to_string();
        let device = job.device;
        std::thread::spawn(move || {
            if let Err(error) = caches.tts_engine(&id, device, voicing) {
                log::warn!("voice: could not get {id} ready: {error}");
            }
        });
    }

    fn wake_installed(&self) -> bool {
        self.0.store.is_installed("kws-zipformer")
            || (cfg!(target_os = "linux") && self.0.store.is_installed(models::OWW_ID))
    }

    fn wake_session_for(&self, settings: &VoiceSettings) -> Result<Box<dyn WakeDetector>, String> {
        #[cfg(target_os = "linux")]
        if self.0.neural_ready(settings) {
            let models = self.0.neural_models()?;
            let thresholds =
                Thresholds::calibrated(settings.wake_sensitivity, settings.wake_owner_peak);
            return Ok(Box::new(NeuralWake {
                pipeline: super::oww::Pipeline::new(models),
                trigger: Trigger::new(thresholds),
            }));
        }
        if !self.0.store.is_installed("kws-zipformer") {
            return Err(
                "Download the phrase spotter in Settings, Voice, to use a custom wake phrase."
                    .into(),
            );
        }
        self.wake_session(&settings.wake_phrase, settings.wake_sensitivity)
    }

    fn wake_session(
        &self,
        phrase: &str,
        sensitivity: f32,
    ) -> Result<Box<dyn WakeDetector>, String> {
        let wake = self.0.wake_engine()?;
        let session = wake.session(phrase, sensitivity)?;
        Ok(Box::new(RealWake { wake, session }))
    }

    fn prewarm(&self, settings: &VoiceSettings) {
        if settings.location != settings::Location::Local {
            return;
        }
        if self.0.warming.swap(true, Ordering::SeqCst) {
            return;
        }
        let caches = self.0.clone();
        let stt = settings.local_stt.clone();
        let store = caches.store.clone();
        let picks: Vec<(String, Lang, i32)> =
            match choice::pick(settings, Lang::En, |id| store.is_installed(id)) {
                choice::Pick::Ready(chosen) => vec![(chosen.model, Lang::En, chosen.voice)],
                choice::Pick::Missing(_) => Vec::new(),
            };
        let device = settings.speech_device;
        let language = settings.language.clone();
        std::thread::spawn(move || {
            let started = std::time::Instant::now();
            if caches.store.is_installed(&stt) {
                if let Err(error) = caches.stt_engine(&stt, language.as_deref()) {
                    log::warn!("voice: could not load {stt}: {error}");
                }
            }
            for (tts, lang, voice) in picks {
                if !caches.store.is_installed(&tts) {
                    continue;
                }
                let voicing = voicing_for(&tts, lang, voice);
                if let Err(error) = caches.tts_engine(&tts, device, voicing) {
                    log::warn!("voice: could not load {tts}: {error}");
                }
            }
            log::info!(
                "voice: local models ready in {} ms",
                started.elapsed().as_millis()
            );
            caches.warming.store(false, Ordering::SeqCst);
        });
    }
}

pub struct ConnTransport {
    app: AppHandle,
}

impl Transport for ConnTransport {
    fn send_text(&self, text: String) -> Result<(), String> {
        let state = self.app.state::<AppState>();
        let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
        let handle = guard.as_ref().ok_or("not connected")?;
        handle.send_text(text).map_err(|e| e.to_string())
    }

    fn send_audio(&self, request_id: &str, seq: u32, payload: &[u8]) -> Result<(), String> {
        let state = self.app.state::<AppState>();
        let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
        let handle = guard.as_ref().ok_or("not connected")?;
        handle
            .send_audio(request_id, seq, payload)
            .map_err(|e| e.to_string())
    }
}

fn quiet_source(app: &AppHandle) -> Arc<dyn Fn() -> bool + Send + Sync> {
    let app = app.clone();
    Arc::new(move || {
        let settings = crate::briefing::service::load_settings(&app);
        crate::briefing::schedule::is_quiet_now(&settings.quiet, &chrono::Local::now())
    })
}

fn transport_source(app: &AppHandle) -> TransportSource {
    let app = app.clone();
    Arc::new(move || {
        let state = app.state::<AppState>();
        let open = {
            let guard = state.connection.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .as_ref()
                .is_some_and(|handle| handle.status().state == LinkState::Open)
        };
        open.then(|| Arc::new(ConnTransport { app: app.clone() }) as Arc<dyn Transport>)
    })
}

struct TauriOut {
    app: AppHandle,
    last: Arc<Mutex<Option<StateInfo>>>,
    presence: Arc<AtomicBool>,
}

impl TauriOut {
    fn presence_visible(&self) -> bool {
        self.presence.load(Ordering::SeqCst)
            && self
                .app
                .get_webview_window(crate::shell::MAIN)
                .is_some_and(|window| {
                    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
                })
    }
}

impl Out for TauriOut {
    fn event(&self, event: Event) {
        if let Event::State(info) = &event {
            *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(info.clone());
            tray::sync_listen_pause(&self.app, info.paused);
        }
        let _ = self.app.emit(EVENT, &event);
    }

    fn show_overlay(&self) {
        if self.presence_visible() {
            return;
        }
        overlay::show(&self.app);
    }

    fn mic_live(&self, live: bool) {
        tray::set_mic_live(&self.app, live);
    }

    fn recording(&self, samples: Vec<i16>) {
        let Ok(dir) = self.app.path().app_data_dir() else {
            return;
        };
        let dir = dir.join("recordings");
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = std::fs::write(
            dir.join(format!("turn-{stamp}.wav")),
            wav_bytes(&samples, super::pcm::TARGET_RATE),
        );
    }
}

struct VoiceTap {
    tx: Sender<Msg>,
    speaking: Mutex<HashSet<String>>,
}

impl Tap for VoiceTap {
    fn text(&self, data: &str) {
        if !server::wants(data) {
            return;
        }
        let Some(message) = server::parse(data) else {
            return;
        };
        {
            let mut speaking = self.speaking.lock().unwrap_or_else(|e| e.into_inner());
            match &message {
                ServerMsg::TtsStart { request_id, .. } => {
                    speaking.insert(request_id.clone());
                }
                ServerMsg::TtsEnd { request_id, .. } => {
                    speaking.remove(request_id);
                }
                _ => {}
            }
        }
        let _ = self.tx.send(Msg::Server(message));
    }

    fn binary(&self, data: &[u8]) -> bool {
        let Ok(frame) = crate::framing::decode(data) else {
            return false;
        };
        let owned = self
            .speaking
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&frame.request_id);
        if owned {
            let _ = self.tx.send(Msg::ServerAudio {
                request_id: frame.request_id,
                pcm: frame.payload,
            });
        }
        owned
    }
}

pub struct VoiceService {
    app: AppHandle,
    tx: Sender<Msg>,
    settings: Mutex<VoiceSettings>,
    pub store: Arc<ModelStore>,
    pub engines: Arc<RealEngines>,
    last: Arc<Mutex<Option<StateInfo>>>,
    summon: Mutex<SummonRouter>,
    talk: Mutex<TalkRouter>,
    talk_started: AtomicBool,
    presence: Arc<AtomicBool>,
}

pub fn models_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("jarvis"))
        .join("voice-models")
}

impl VoiceService {
    pub fn start(app: &AppHandle) -> Arc<Self> {
        let initial = settings::load(app);
        let store = Arc::new(ModelStore::new(
            models_dir(app),
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::limited(5))
                .connect_timeout(Duration::from_secs(20))
                .build()
                .unwrap_or_default(),
        ));
        let engines = Arc::new(RealEngines::new(store.clone()));
        let (tx, rx) = channel::<Msg>();
        let last = Arc::new(Mutex::new(None));
        let presence = Arc::new(AtomicBool::new(false));
        let deps = Deps {
            out: Arc::new(TauriOut {
                app: app.clone(),
                last: last.clone(),
                presence: presence.clone(),
            }),
            hw: Arc::new(RealHardware),
            engines: engines.clone(),
            transport: transport_source(app),
            quiet: quiet_source(app),
        };
        let mut controller = Controller::new(deps, tx.clone());
        let _ = tx.send(Msg::Settings(Box::new(initial.clone())));
        std::thread::Builder::new()
            .name("jarvis-voice".into())
            .spawn(move || {
                let mut last_tick = std::time::Instant::now();
                loop {
                    let wait = if controller.busy() {
                        Duration::from_millis(50)
                    } else {
                        Duration::from_secs(1)
                    };
                    match rx.recv_timeout(wait) {
                        Ok(message) => controller.handle(message),
                        Err(RecvTimeoutError::Timeout) => {}
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                    if last_tick.elapsed() >= wait {
                        last_tick = std::time::Instant::now();
                        controller.handle(Msg::Tick);
                    }
                }
            })
            .ok();
        let service = Arc::new(Self {
            app: app.clone(),
            tx: tx.clone(),
            summon: Mutex::new(SummonRouter::new(initial.ptt_enabled)),
            settings: Mutex::new(initial),
            store,
            engines,
            last,
            talk: Mutex::new(TalkRouter::default()),
            talk_started: AtomicBool::new(false),
            presence,
        });
        app.state::<AppState>().fanout.set_tap(Arc::new(VoiceTap {
            tx,
            speaking: Mutex::new(HashSet::new()),
        }));
        service
    }

    pub fn send(&self, message: Msg) {
        let _ = self.tx.send(message);
    }

    pub fn settings(&self) -> VoiceSettings {
        self.settings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn state(&self) -> Option<StateInfo> {
        self.last.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set_presence(&self, active: bool) {
        self.presence.store(active, Ordering::SeqCst);
    }

    pub fn talk_started(&self) -> bool {
        self.talk_started.load(Ordering::SeqCst)
    }

    pub fn mark_talk_started(&self) {
        self.talk_started.store(true, Ordering::SeqCst);
    }

    pub fn apply(&self, next: VoiceSettings) -> Result<(), tauri_plugin_store::Error> {
        settings::save(&self.app, &next)?;
        self.summon
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .set_ptt(next.ptt_enabled);
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = next.clone();
        self.send(Msg::Settings(Box::new(next)));
        Ok(())
    }

    pub fn on_summon(self: &Arc<Self>, event: HotkeyEvent) {
        let (action, armed) = {
            let mut router = self.summon.lock().unwrap_or_else(|e| e.into_inner());
            let ptt = self.settings().ptt_enabled;
            router.set_ptt(ptt);
            router.on_event(&event)
        };
        if event.phase == KeyPhase::Down && self.settings().ptt_enabled {
            self.send(Msg::Arm);
        }
        if let Armed::After(delay) = armed {
            let generation = self
                .summon
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .generation();
            let this = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(delay);
                let action = this
                    .summon
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .on_timer(generation);
                if let Some(action) = action {
                    this.perform(action);
                }
            });
        }
        if let Some(action) = action {
            self.perform(action);
        }
    }

    pub fn on_talk(&self, event: HotkeyEvent) {
        if self.settings().talk_shortcut.is_none() {
            return;
        }
        let action = self
            .talk
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .on_event(&event);
        match action {
            Some(PressAction::BeginTalk) => {
                self.send(Msg::Arm);
                self.send(Msg::Press(PressAction::BeginTalk));
            }
            Some(action) => self.send(Msg::Press(action)),
            None => {}
        }
    }

    fn perform(&self, action: PressAction) {
        match action {
            PressAction::Toggle => {
                self.send(Msg::Disarm);
                overlay::toggle(&self.app);
            }
            PressAction::BeginTalk => self.send(Msg::Press(PressAction::BeginTalk)),
            PressAction::EndTalk => self.send(Msg::Press(PressAction::EndTalk)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_engine_still_in_use_is_waited_for_before_it_is_dropped() {
        let engine = Arc::new(7u8);
        let user = engine.clone();
        let started = std::time::Instant::now();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            drop(user);
        });
        let probe = Arc::downgrade(&engine);
        wait_released([engine], Duration::from_secs(3));
        assert!(started.elapsed() >= Duration::from_millis(140));
        assert!(probe.upgrade().is_none());
        handle.join().unwrap();
    }

    #[test]
    fn the_wait_gives_up_after_the_limit() {
        let engine = Arc::new(1u8);
        let _held = engine.clone();
        let started = std::time::Instant::now();
        wait_released([engine], Duration::from_millis(100));
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
