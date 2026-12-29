use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use super::*;
use crate::voice::server::tests::Recorder;
use crate::voice::settings::FollowUpMode;

#[derive(Default)]
struct FakeOut {
    events: Mutex<Vec<Event>>,
    overlays: AtomicUsize,
    mic: Mutex<Vec<bool>>,
    recordings: Mutex<Vec<usize>>,
}

impl Out for FakeOut {
    fn event(&self, event: Event) {
        self.events.lock().unwrap().push(event);
    }
    fn show_overlay(&self) {
        self.overlays.fetch_add(1, Ordering::SeqCst);
    }
    fn mic_live(&self, live: bool) {
        self.mic.lock().unwrap().push(live);
    }
    fn recording(&self, samples: Vec<i16>) {
        self.recordings.lock().unwrap().push(samples.len());
    }
}

impl FakeOut {
    fn languages(&self) -> Vec<Lang> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                Event::Final { language, .. } => Some(*language),
                _ => None,
            })
            .collect()
    }
    fn finals(&self) -> Vec<(String, Source)> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                Event::Final { text, source, .. } => Some((text.clone(), *source)),
                _ => None,
            })
            .collect()
    }
    fn partials(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                Event::Partial { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect()
    }
    fn notices(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                Event::Notice { code, .. } => Some(code.clone()),
                _ => None,
            })
            .collect()
    }
    fn levels(&self, speaking: bool) -> Vec<f32> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                Event::Level { level, speaking: s } if *s == speaking => Some(*level),
                _ => None,
            })
            .collect()
    }
    fn last_state(&self) -> StateInfo {
        self.events
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find_map(|e| match e {
                Event::State(info) => Some(info.clone()),
                _ => None,
            })
            .expect("a state event")
    }
}

struct FakeMic(Arc<AtomicUsize>);

impl Mic for FakeMic {}

impl Drop for FakeMic {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct FakeSpeaker {
    pushed: Mutex<Vec<(usize, u32)>>,
    drain: Mutex<Option<DrainSink>>,
    finished: AtomicBool,
    stops: AtomicUsize,
    begins: AtomicUsize,
    level: Mutex<f32>,
    queue_empty: AtomicBool,
}

impl Speaker for FakeSpeaker {
    fn begin(&self, on_drain: DrainSink) {
        self.begins.fetch_add(1, Ordering::SeqCst);
        self.finished.store(false, Ordering::SeqCst);
        *self.drain.lock().unwrap() = Some(on_drain);
    }
    fn push(&self, samples: &[f32], rate: u32) {
        self.pushed.lock().unwrap().push((samples.len(), rate));
    }
    fn finish(&self) {
        self.finished.store(true, Ordering::SeqCst);
    }
    fn stop(&self) {
        self.stops.fetch_add(1, Ordering::SeqCst);
    }
    fn level(&self) -> f32 {
        *self.level.lock().unwrap()
    }
    fn drained(&self) -> bool {
        self.finished.load(Ordering::SeqCst) && self.queue_empty.load(Ordering::SeqCst)
    }
}

struct FakeHw {
    live: Arc<AtomicUsize>,
    opened: Arc<AtomicUsize>,
    sink: Mutex<Option<FrameSink>>,
    fail: Mutex<Option<AudioError>>,
    speaker: Arc<FakeSpeaker>,
}

impl Hardware for FakeHw {
    fn open_mic(
        &self,
        _device: Option<&str>,
        frames: FrameSink,
        _errors: ErrorSink,
    ) -> Result<Box<dyn Mic>, AudioError> {
        if let Some(error) = self.fail.lock().unwrap().clone() {
            return Err(error);
        }
        self.live.fetch_add(1, Ordering::SeqCst);
        self.opened.fetch_add(1, Ordering::SeqCst);
        *self.sink.lock().unwrap() = Some(frames);
        Ok(Box::new(FakeMic(self.live.clone())))
    }
    fn open_speaker(
        &self,
        _device: Option<&str>,
        _errors: ErrorSink,
    ) -> Result<Arc<dyn Speaker>, AudioError> {
        Ok(self.speaker.clone())
    }
}

struct FakeTranscribe {
    words: Vec<&'static str>,
    heard: usize,
    pushes: Arc<AtomicUsize>,
    lang: Option<Lang>,
}

impl Transcribe for FakeTranscribe {
    fn push(&mut self, _samples: &[i16]) -> Option<String> {
        self.pushes.fetch_add(1, Ordering::SeqCst);
        self.heard += 1;
        if self.heard.is_multiple_of(10) && self.heard / 10 <= self.words.len() {
            Some(self.words[..self.heard / 10].join(" "))
        } else {
            None
        }
    }
    fn finish(&mut self) -> Result<String, String> {
        Ok(self.words.join(" "))
    }
    fn language(&self) -> Option<Lang> {
        self.lang
    }
}

struct FakeWake {
    continuous: bool,
}

impl WakeDetector for FakeWake {
    fn feed(&mut self, frame: &[i16]) -> bool {
        frame.first() == Some(&9999)
    }

    fn read(&mut self, frame: &[i16]) -> Reading {
        let (grade, score) = match frame.first() {
            Some(9999) => (Grade::Confident(0.97), 0.97),
            Some(9998) => (Grade::Borderline(0.3), 0.3),
            Some(9997) => (Grade::Borderline(0.7), 0.7),
            _ => (Grade::None, 0.01),
        };
        Reading {
            grade,
            score: self.continuous.then_some(score),
        }
    }

    fn continuous(&self) -> bool {
        self.continuous
    }

    fn thresholds(&self) -> Option<Thresholds> {
        Some(Thresholds {
            low: 0.18,
            high: 0.55,
        })
    }
}

struct FakeEngines {
    stt: AtomicBool,
    tts: AtomicBool,
    wake: AtomicBool,
    continuous: AtomicBool,
    sessions: AtomicUsize,
    synths: Mutex<Vec<String>>,
    picks: Mutex<Vec<(String, i32, Lang)>>,
    warmed: Mutex<Vec<(String, i32, Lang)>>,
    previous: Mutex<Vec<Lang>>,
    heard: Mutex<Option<Lang>>,
    installed: Mutex<Vec<String>>,
    pushes: Arc<AtomicUsize>,
    reply: Mutex<Vec<&'static str>>,
}

impl Engines for FakeEngines {
    fn stt_installed(&self, _id: &str) -> bool {
        self.stt.load(Ordering::SeqCst)
    }
    fn stt_session(
        &self,
        _id: &str,
        _lang: Option<&str>,
        previous: Lang,
    ) -> Result<Box<dyn Transcribe>, String> {
        self.sessions.fetch_add(1, Ordering::SeqCst);
        self.previous.lock().unwrap().push(previous);
        Ok(Box::new(FakeTranscribe {
            words: self.reply.lock().unwrap().clone(),
            heard: 0,
            pushes: self.pushes.clone(),
            lang: *self.heard.lock().unwrap(),
        }))
    }
    fn tts_installed(&self, id: &str) -> bool {
        let extra = self.installed.lock().unwrap();
        self.tts.load(Ordering::SeqCst) && (extra.is_empty() || extra.iter().any(|held| held == id))
    }
    fn synth(&self, job: &SynthJob<'_>) -> Result<(Vec<f32>, u32), String> {
        self.synths.lock().unwrap().push(job.text.to_string());
        self.picks
            .lock()
            .unwrap()
            .push((job.id.to_string(), job.voice, job.lang));
        Ok((vec![0.2; 2205], 22050))
    }
    fn warm(&self, job: &SynthJob<'_>) {
        self.warmed
            .lock()
            .unwrap()
            .push((job.id.to_string(), job.voice, job.lang));
    }
    fn wake_installed(&self) -> bool {
        self.wake.load(Ordering::SeqCst)
    }
    fn wake_session(&self, _phrase: &str, _s: f32) -> Result<Box<dyn WakeDetector>, String> {
        Ok(Box::new(FakeWake {
            continuous: self.continuous.load(Ordering::SeqCst),
        }))
    }
    fn prewarm(&self, _settings: &VoiceSettings) {}
}

struct Rig {
    controller: Controller,
    rx: Receiver<Msg>,
    out: Arc<FakeOut>,
    hw: Arc<FakeHw>,
    engines: Arc<FakeEngines>,
    transport: Arc<Recorder>,
    online: Arc<AtomicBool>,
}

fn rig() -> Rig {
    let out = Arc::new(FakeOut::default());
    let hw = Arc::new(FakeHw {
        live: Arc::new(AtomicUsize::new(0)),
        opened: Arc::new(AtomicUsize::new(0)),
        sink: Mutex::new(None),
        fail: Mutex::new(None),
        speaker: Arc::new(FakeSpeaker::default()),
    });
    let engines = Arc::new(FakeEngines {
        stt: AtomicBool::new(true),
        tts: AtomicBool::new(true),
        wake: AtomicBool::new(true),
        continuous: AtomicBool::new(false),
        sessions: AtomicUsize::new(0),
        synths: Mutex::new(Vec::new()),
        picks: Mutex::new(Vec::new()),
        warmed: Mutex::new(Vec::new()),
        previous: Mutex::new(Vec::new()),
        heard: Mutex::new(None),
        installed: Mutex::new(Vec::new()),
        pushes: Arc::new(AtomicUsize::new(0)),
        reply: Mutex::new(vec!["what", "time", "is", "it"]),
    });
    let transport = Arc::new(Recorder::default());
    let online = Arc::new(AtomicBool::new(true));
    let source_transport = transport.clone();
    let source_online = online.clone();
    let (tx, rx) = channel();
    let controller = Controller::new(
        Deps {
            out: out.clone(),
            hw: hw.clone(),
            engines: engines.clone(),
            transport: Arc::new(move || {
                source_online
                    .load(Ordering::SeqCst)
                    .then(|| source_transport.clone() as Arc<dyn Transport>)
            }),
        },
        tx,
    );
    Rig {
        controller,
        rx,
        out,
        hw,
        engines,
        transport,
        online,
    }
}

impl Rig {
    fn settings(&mut self, edit: impl FnOnce(&mut VoiceSettings)) {
        let mut settings = VoiceSettings::default();
        edit(&mut settings);
        self.controller.handle(Msg::Settings(Box::new(settings)));
    }

    fn pump(&mut self) {
        while let Ok(msg) = self.rx.recv_timeout(Duration::from_millis(250)) {
            if matches!(msg, Msg::Frame(_)) {
                continue;
            }
            self.controller.handle(msg);
        }
    }

    fn frames(&mut self, frame: &[i16], count: usize) {
        for _ in 0..count {
            self.controller.handle(Msg::Frame(frame.to_vec()));
        }
    }

    fn mic_live(&self) -> usize {
        self.hw.live.load(Ordering::SeqCst)
    }

    fn sent(&self) -> Vec<Value> {
        self.transport.texts.lock().unwrap().clone()
    }
}

fn quiet() -> Vec<i16> {
    vec![20; 320]
}

fn loud() -> Vec<i16> {
    (0..320)
        .map(|i| if i % 2 == 0 { 6000 } else { -6000 })
        .collect()
}

fn wake_marker() -> Vec<i16> {
    vec![9999; 320]
}

fn wake_on(settings: &mut VoiceSettings) {
    settings.wake_enabled = true;
}

#[test]
fn the_mic_stays_closed_until_something_needs_it() {
    let mut rig = rig();
    rig.settings(|_| {});
    assert_eq!(rig.mic_live(), 0);
    assert_eq!(rig.out.last_state().phase, Phase::Off);
    assert!(!rig.out.last_state().mic_live);
    rig.settings(wake_on);
    assert_eq!(rig.mic_live(), 1);
    assert_eq!(rig.out.last_state().phase, Phase::Armed);
    assert!(rig.out.last_state().mic_live);
    assert_eq!(*rig.out.mic.lock().unwrap(), vec![true]);
}

#[test]
fn the_wake_word_opens_a_turn_and_silence_ends_it() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.frames(&quiet(), 5);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    assert_eq!(rig.out.overlays.load(Ordering::SeqCst), 1);
    assert_eq!(rig.out.last_state().source, Some(Source::Wake));
    rig.frames(&loud(), 40);
    rig.frames(&quiet(), 50);
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    rig.pump();
    assert_eq!(
        rig.out.finals(),
        vec![("what time is it".to_string(), Source::Wake)]
    );
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert_eq!(rig.mic_live(), 1);
    assert!(!rig.out.partials().is_empty());
}

#[test]
fn nothing_reaches_the_server_for_a_local_turn() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.frames(&wake_marker(), 1);
    rig.frames(&loud(), 30);
    rig.frames(&quiet(), 50);
    rig.pump();
    assert!(rig.sent().is_empty());
    assert!(rig.transport.audio.lock().unwrap().is_empty());
    assert_eq!(rig.engines.sessions.load(Ordering::SeqCst), 1);
}

#[test]
fn hold_to_talk_records_from_the_press_and_sends_on_release() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    assert_eq!(rig.mic_live(), 1);
    rig.frames(&loud(), 12);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    assert_eq!(rig.controller.phase(), Phase::Listening);
    assert_eq!(rig.out.last_state().source, Some(Source::Talk));
    assert_eq!(rig.engines.pushes.load(Ordering::SeqCst), 12);
    rig.frames(&loud(), 30);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    rig.frames(&quiet(), 80);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    rig.pump();
    assert_eq!(rig.out.finals().len(), 1);
    assert_eq!(rig.out.finals()[0].1, Source::Talk);
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn a_mic_button_turn_ends_on_its_own_after_the_user_stops_talking() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Listen);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    assert_eq!(rig.out.last_state().source, Some(Source::Mic));
    rig.frames(&loud(), 30);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    rig.frames(&quiet(), 50);
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    rig.pump();
    assert_eq!(rig.out.finals()[0].1, Source::Mic);
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn a_mic_button_turn_ends_in_a_noisy_room() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Listen);
    rig.frames(&loud(), 30);
    let hum: Vec<i16> = (0..320)
        .map(|i| if i % 2 == 0 { 1500 } else { -1500 })
        .collect();
    rig.frames(&hum, 60);
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
}

fn hot_frame(seed: &mut u64, level: f32) -> Vec<i16> {
    let peak = level * 3.0_f32.sqrt() * 32768.0;
    (0..320)
        .map(|_| {
            *seed ^= *seed << 13;
            *seed ^= *seed >> 7;
            *seed ^= *seed << 17;
            let unit = (*seed >> 40) as f32 / (1u64 << 24) as f32;
            ((unit * 2.0 - 1.0) * peak) as i16
        })
        .collect()
}

#[test]
fn a_mic_button_turn_ends_on_a_hot_noisy_microphone() {
    let mut rig = rig();
    rig.settings(|_| {});
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    rig.controller.handle(Msg::Listen);
    for _ in 0..40 {
        let level = 0.03 + 0.08 * (seed % 100) as f32 / 100.0;
        let frame = hot_frame(&mut seed, level);
        rig.controller.handle(Msg::Frame(frame));
    }
    for _ in 0..80 {
        let frame = hot_frame(&mut seed, 0.2);
        rig.controller.handle(Msg::Frame(frame));
    }
    assert_eq!(rig.controller.phase(), Phase::Listening);
    for _ in 0..100 {
        let frame = hot_frame(&mut seed, 0.05);
        rig.controller.handle(Msg::Frame(frame));
    }
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
}

#[test]
fn a_mic_button_turn_in_a_hot_room_with_no_speech_gives_up_quickly() {
    let mut rig = rig();
    rig.settings(|_| {});
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    rig.controller.handle(Msg::Listen);
    for _ in 0..215 {
        let frame = hot_frame(&mut seed, 0.07);
        rig.controller.handle(Msg::Frame(frame));
    }
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert!(rig.out.notices().iter().any(|code| code == "no_speech"));
}

#[test]
fn a_mic_button_turn_that_hears_nothing_gives_up() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Listen);
    rig.frames(&quiet(), 400);
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert!(rig.out.notices().iter().any(|code| code == "no_speech"));
}

#[test]
fn finishing_sends_whatever_was_heard_so_far() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Listen);
    rig.frames(&loud(), 20);
    rig.controller.handle(Msg::Finish);
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    rig.pump();
    assert_eq!(rig.out.finals().len(), 1);
}

#[test]
fn a_held_key_turn_still_stops_at_the_hard_cap() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&quiet(), 1_600);
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
}

#[test]
fn a_tap_opens_the_mic_briefly_and_then_lets_go_without_a_turn() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.frames(&loud(), 3);
    assert_eq!(rig.mic_live(), 1);
    rig.controller.handle(Msg::Disarm);
    assert_eq!(rig.mic_live(), 0);
    assert!(rig.out.finals().is_empty());
    assert_eq!(rig.engines.sessions.load(Ordering::SeqCst), 0);
    assert_eq!(rig.out.overlays.load(Ordering::SeqCst), 0);
}

#[test]
fn a_tap_with_the_wake_word_on_keeps_the_mic_for_the_wake_word() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Disarm);
    assert_eq!(rig.mic_live(), 1);
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn server_mode_streams_audio_over_the_protocol_and_waits_for_the_final_text() {
    let mut rig = rig();
    rig.settings(|s| {
        s.location = Location::Server;
        s.server_stt_engine = Some("whispercpp".into());
    });
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    assert_eq!(rig.engines.sessions.load(Ordering::SeqCst), 0);
    let start = rig.sent()[0].clone();
    assert_eq!(start["type"], "stt_start");
    assert_eq!(start["engine"], "whispercpp");
    let request_id = start["requestId"].as_str().unwrap().to_string();
    rig.frames(&loud(), 30);
    rig.controller.handle(Msg::Server(ServerMsg::SttPartial {
        request_id: request_id.clone(),
        text: "what ti".into(),
    }));
    assert_eq!(rig.out.partials(), vec!["what ti".to_string()]);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    let sent = rig.sent();
    assert_eq!(sent.last().unwrap()["type"], "stt_stop");
    assert_eq!(sent.last().unwrap()["requestId"], request_id.as_str());
    let audio = rig.transport.audio.lock().unwrap().clone();
    assert!(!audio.is_empty());
    assert!(audio.iter().all(|(id, _, _)| *id == request_id));
    let seqs: Vec<u32> = audio.iter().map(|(_, s, _)| *s).collect();
    assert_eq!(seqs, (0..seqs.len() as u32).collect::<Vec<_>>());
    rig.controller.handle(Msg::Server(ServerMsg::SttFinal {
        request_id: "someone-else".into(),
        text: "wrong".into(),
    }));
    assert!(rig.out.finals().is_empty());
    rig.controller.handle(Msg::Server(ServerMsg::SttFinal {
        request_id,
        text: "what time is it".into(),
    }));
    assert_eq!(
        rig.out.finals(),
        vec![("what time is it".to_string(), Source::Talk)]
    );
    assert_eq!(rig.controller.phase(), Phase::Off);
}

#[test]
fn a_server_error_ends_the_turn_with_a_notice() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    let request_id = rig.sent()[0]["requestId"].as_str().unwrap().to_string();
    rig.controller.handle(Msg::Server(ServerMsg::Error {
        request_id: Some(request_id),
        code: "STT_FAILED".into(),
        message: "Speech recognition failed.".into(),
    }));
    assert_eq!(rig.out.notices(), vec!["stt_failed".to_string()]);
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn server_mode_without_a_connection_says_so() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.online.store(false, Ordering::SeqCst);
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    assert_eq!(rig.out.notices(), vec!["offline".to_string()]);
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn a_missing_local_model_is_reported_instead_of_listening() {
    let mut rig = rig();
    rig.engines.stt.store(false, Ordering::SeqCst);
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    assert_eq!(rig.out.notices(), vec!["model_missing".to_string()]);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn the_wake_word_model_missing_is_visible_in_the_state() {
    let mut rig = rig();
    rig.engines.wake.store(false, Ordering::SeqCst);
    rig.settings(wake_on);
    let state = rig.out.last_state();
    assert!(!state.wake_ready);
    assert!(state.error.unwrap().contains("wake word model"));
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn a_long_first_sentence_starts_playing_after_its_first_phrase() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "Good evening, sir, I have checked your calendar, and you have two meetings. Shall I read them?".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    assert_eq!(
        *rig.engines.synths.lock().unwrap(),
        vec![
            "Good evening, sir, I have checked your calendar,".to_string(),
            "and you have two meetings.".to_string(),
            "Shall I read them?".to_string()
        ]
    );
    assert_eq!(rig.hw.speaker.pushed.lock().unwrap().len(), 3);
}

#[test]
fn more_text_is_spoken_after_the_current_speech_and_never_twice() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "Checking that now, sir.".into(),
        language: None,
    });
    rig.controller.handle(Msg::SpeakMore {
        text: "Your next meeting is at nine.".into(),
        language: None,
    });
    for _ in 0..4 {
        rig.pump_until_idle_speaking();
    }
    assert_eq!(
        *rig.engines.synths.lock().unwrap(),
        vec![
            "Checking that now, sir.".to_string(),
            "Your next meeting is at nine.".to_string()
        ]
    );
    assert_eq!(rig.controller.phase(), Phase::Off);
}

#[test]
fn stopping_clears_text_that_was_waiting_to_be_spoken() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "First part.".into(),
        language: None,
    });
    rig.controller.handle(Msg::SpeakMore {
        text: "Second part.".into(),
        language: None,
    });
    rig.controller.handle(Msg::StopSpeaking);
    for _ in 0..4 {
        rig.pump_until_idle_speaking();
    }
    assert!(rig.engines.synths.lock().unwrap().len() <= 1);
    assert!(!rig
        .engines
        .synths
        .lock()
        .unwrap()
        .contains(&"Second part.".to_string()));
}

#[test]
fn an_engine_note_reaches_the_user_as_a_notice() {
    let mut rig = rig();
    rig.controller
        .handle(Msg::EngineNote("GPU speech could not start.".into()));
    let found = rig.out.events.lock().unwrap().iter().any(|event| {
        matches!(event, Event::Notice { code, message, .. }
            if code == "speech_device" && message.contains("GPU speech"))
    });
    assert!(found);
}

#[test]
fn local_replies_are_synthesised_sentence_by_sentence() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "It is noon. Lunch time!".into(),
        language: None,
    });
    assert_eq!(rig.controller.phase(), Phase::Speaking);
    rig.pump_until_idle_speaking();
    assert_eq!(
        *rig.engines.synths.lock().unwrap(),
        vec!["It is noon.".to_string(), "Lunch time!".to_string()]
    );
    assert!(rig.hw.speaker.finished.load(Ordering::SeqCst));
    assert_eq!(rig.hw.speaker.pushed.lock().unwrap().len(), 2);
    assert!(rig.sent().is_empty());
    let spoke = rig.out.events.lock().unwrap().iter().any(|e| {
        matches!(
            e,
            Event::Spoke {
                location: Location::Local,
                ..
            }
        )
    });
    assert!(spoke);
}

impl Rig {
    fn pump_until_idle_speaking(&mut self) {
        self.pump();
        let drain = self.hw.speaker.drain.lock().unwrap().clone();
        if let Some(drain) = drain {
            drain();
        }
        self.pump();
    }
}

#[test]
fn finishing_playback_returns_to_rest() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.controller.handle(Msg::Speak {
        text: "Hello there.".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn server_replies_go_through_a_tts_request_and_play_the_streamed_pcm() {
    let mut rig = rig();
    rig.settings(|s| {
        s.location = Location::Server;
        s.server_tts_engine = Some("piper".into());
        s.server_tts_voice = Some("amy".into());
    });
    rig.controller.handle(Msg::Speak {
        text: "Hello there".into(),
        language: None,
    });
    let request = rig.sent()[0].clone();
    assert_eq!(request["type"], "tts_request");
    assert_eq!(request["voice"], "amy");
    assert!(rig.engines.synths.lock().unwrap().is_empty());
    let id = request["requestId"].as_str().unwrap().to_string();
    rig.controller.handle(Msg::Server(ServerMsg::TtsStart {
        request_id: id.clone(),
        sample_rate: 22050,
        format: "pcm_s16le".into(),
    }));
    rig.controller.handle(Msg::ServerAudio {
        request_id: id.clone(),
        pcm: vec![0, 1, 2, 3, 4, 5, 6, 7],
    });
    rig.controller.handle(Msg::ServerAudio {
        request_id: "other".into(),
        pcm: vec![0; 8],
    });
    assert_eq!(*rig.hw.speaker.pushed.lock().unwrap(), vec![(4, 22050)]);
    rig.controller.handle(Msg::Server(ServerMsg::TtsEnd {
        request_id: id,
        cancelled: false,
        error: None,
    }));
    assert!(rig.hw.speaker.finished.load(Ordering::SeqCst));
}

#[test]
fn speech_the_server_starts_for_a_chat_turn_is_played_too() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.controller.handle(Msg::Server(ServerMsg::TtsStart {
        request_id: "chat-1".into(),
        sample_rate: 16000,
        format: "pcm_s16le".into(),
    }));
    assert_eq!(rig.controller.phase(), Phase::Speaking);
    rig.controller.handle(Msg::ServerAudio {
        request_id: "chat-1".into(),
        pcm: vec![0; 640],
    });
    assert_eq!(*rig.hw.speaker.pushed.lock().unwrap(), vec![(320, 16000)]);
}

#[test]
fn the_wake_word_interrupts_speech_and_starts_listening() {
    let mut rig = rig();
    rig.settings(|s| {
        s.wake_enabled = true;
        s.location = Location::Server;
    });
    rig.controller.handle(Msg::Speak {
        text: "A long answer".into(),
        language: None,
    });
    let id = rig.sent()[0]["requestId"].as_str().unwrap().to_string();
    rig.controller.handle(Msg::Server(ServerMsg::TtsStart {
        request_id: id.clone(),
        sample_rate: 22050,
        format: "pcm_s16le".into(),
    }));
    assert_eq!(rig.controller.phase(), Phase::Speaking);
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.hw.speaker.stops.load(Ordering::SeqCst), 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    let sent = rig.sent();
    let cancel = sent.iter().find(|m| m["type"] == "tts_cancel").unwrap();
    assert_eq!(cancel["requestId"], id.as_str());
    assert!(sent.iter().any(|m| m["type"] == "stt_start"));
    rig.controller.handle(Msg::ServerAudio {
        request_id: id,
        pcm: vec![0; 640],
    });
    assert!(rig.hw.speaker.pushed.lock().unwrap().is_empty());
}

#[test]
fn push_to_talk_interrupts_local_speech() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "One. Two. Three. Four.".into(),
        language: None,
    });
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    assert_eq!(rig.hw.speaker.stops.load(Ordering::SeqCst), 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    rig.pump();
    assert!(
        !rig.hw.speaker.finished.load(Ordering::SeqCst)
            || rig.engines.synths.lock().unwrap().len() <= 4
    );
}

#[test]
fn stopping_speech_cancels_the_server_request_once() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.controller.handle(Msg::Speak {
        text: "Hi there".into(),
        language: None,
    });
    rig.controller.handle(Msg::StopSpeaking);
    rig.controller.handle(Msg::StopSpeaking);
    let cancels = rig
        .sent()
        .iter()
        .filter(|m| m["type"] == "tts_cancel")
        .count();
    assert_eq!(cancels, 1);
    assert_eq!(rig.controller.phase(), Phase::Off);
}

#[test]
fn escape_cancels_a_listening_server_turn_without_a_result() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&loud(), 5);
    rig.controller.handle(Msg::Cancel);
    let sent = rig.sent();
    assert_eq!(sent.last().unwrap()["type"], "stt_cancel");
    assert!(rig.out.finals().is_empty());
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.mic_live(), 0);
    assert!(rig.out.notices().contains(&"cancelled".to_string()));
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    assert!(rig.out.finals().is_empty());
}

#[test]
fn escape_while_waiting_for_text_drops_the_late_result() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&loud(), 5);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    rig.controller.handle(Msg::Cancel);
    rig.pump();
    assert!(rig.out.finals().is_empty());
}

#[test]
fn pausing_closes_the_mic_and_ignores_the_wake_word() {
    let mut rig = rig();
    rig.settings(wake_on);
    assert_eq!(rig.mic_live(), 1);
    rig.controller.handle(Msg::Paused(true));
    assert_eq!(rig.mic_live(), 0);
    assert!(rig.out.last_state().paused);
    assert_eq!(rig.out.last_state().phase, Phase::Off);
    rig.frames(&wake_marker(), 3);
    assert_eq!(rig.controller.phase(), Phase::Off);
    rig.controller.handle(Msg::Paused(false));
    assert_eq!(rig.mic_live(), 1);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert_eq!(*rig.out.mic.lock().unwrap(), vec![true, false, true]);
}

#[test]
fn push_to_talk_still_works_while_the_wake_word_is_paused() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.controller.handle(Msg::Paused(true));
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    assert_eq!(rig.controller.phase(), Phase::Listening);
}

#[test]
fn a_denied_microphone_is_reported_with_its_own_code() {
    let mut rig = rig();
    *rig.hw.fail.lock().unwrap() = Some(AudioError::Permission("denied".into()));
    rig.settings(wake_on);
    assert_eq!(rig.out.notices(), vec!["mic_permission".to_string()]);
    assert_eq!(rig.out.last_state().error.as_deref(), Some("denied"));
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.hw.opened.load(Ordering::SeqCst), 0);
    *rig.hw.fail.lock().unwrap() = None;
    rig.settings(wake_on);
    assert_eq!(rig.mic_live(), 1);
    assert!(rig.out.last_state().error.is_none());
}

#[test]
fn a_device_failure_mid_turn_drops_it() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.controller.handle(Msg::MicFailed {
        generation: 1,
        error: AudioError::NoDevice("unplugged".into()),
    });
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert!(rig.out.notices().contains(&"mic_missing".to_string()));
}

#[test]
fn an_error_from_a_microphone_that_was_already_closed_is_ignored() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Disarm);
    assert_eq!(rig.mic_live(), 0);
    rig.controller.handle(Msg::MicFailed {
        generation: 1,
        error: AudioError::Other("I/O error".into()),
    });
    assert!(rig.out.notices().is_empty());
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::MicFailed {
        generation: 1,
        error: AudioError::Other("stale".into()),
    });
    assert_eq!(rig.mic_live(), 1);
    assert!(rig.out.notices().is_empty());
    rig.controller.handle(Msg::MicFailed {
        generation: 2,
        error: AudioError::Other("real".into()),
    });
    assert_eq!(rig.mic_live(), 0);
    assert_eq!(rig.out.notices(), vec!["mic_failed".to_string()]);
}

#[test]
fn a_failing_speaker_is_retried_and_then_reported() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "Hello there.".into(),
        language: None,
    });
    rig.pump();
    assert_eq!(rig.engines.synths.lock().unwrap().len(), 1);
    let failure = |generation| Msg::SpeakerFailed {
        generation,
        error: AudioError::Other("I/O error".into()),
    };
    rig.controller.handle(failure(1));
    assert_eq!(rig.controller.phase(), Phase::Speaking);
    rig.pump();
    assert_eq!(rig.engines.synths.lock().unwrap().len(), 2);
    rig.controller.handle(failure(1));
    assert_eq!(rig.engines.synths.lock().unwrap().len(), 2);
    rig.controller.handle(failure(2));
    rig.pump();
    assert_eq!(rig.engines.synths.lock().unwrap().len(), 3);
    assert!(rig.out.notices().is_empty());
    rig.controller.handle(failure(3));
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.out.notices(), vec!["speaker_failed".to_string()]);
}

#[test]
fn a_speaker_error_after_the_last_sample_counts_as_finished_not_failed() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "Hello there.".into(),
        language: None,
    });
    rig.pump();
    rig.hw.speaker.queue_empty.store(true, Ordering::SeqCst);
    rig.controller.handle(Msg::SpeakerFailed {
        generation: 1,
        error: AudioError::Other("I/O error".into()),
    });
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert!(rig.out.notices().is_empty());
    assert_eq!(rig.engines.synths.lock().unwrap().len(), 1);
}

#[test]
fn a_speaker_error_after_the_speech_ended_is_ignored() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::SpeakerFailed {
        generation: 1,
        error: AudioError::Other("late".into()),
    });
    assert!(rig.out.notices().is_empty());
    assert_eq!(rig.controller.phase(), Phase::Off);
}

#[test]
fn the_core_gets_mic_levels_while_listening_and_speaker_levels_while_speaking() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    std::thread::sleep(Duration::from_millis(60));
    rig.frames(&loud(), 1);
    let mic = rig.out.levels(false);
    assert!(!mic.is_empty());
    assert!(mic.iter().all(|l| (0.0..=1.0).contains(l)));
    assert!(mic.last().copied().unwrap() > 0.5);
    rig.controller.handle(Msg::Cancel);
    rig.controller.handle(Msg::Speak {
        text: "Hello.".into(),
        language: None,
    });
    *rig.hw.speaker.level.lock().unwrap() = 0.7;
    rig.controller.handle(Msg::Tick);
    assert_eq!(rig.out.levels(true).last().copied(), Some(0.7));
}

#[test]
fn the_meter_opens_the_mic_for_the_settings_screen_and_closes_it_again() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Meter(true));
    assert_eq!(rig.mic_live(), 1);
    std::thread::sleep(Duration::from_millis(60));
    rig.frames(&loud(), 1);
    assert!(!rig.out.levels(false).is_empty());
    rig.controller.handle(Msg::Meter(false));
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn the_test_turn_listens_without_opening_the_overlay() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::StartTest);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    assert_eq!(rig.out.overlays.load(Ordering::SeqCst), 0);
    rig.frames(&loud(), 30);
    rig.frames(&quiet(), 50);
    rig.pump();
    assert_eq!(rig.out.finals()[0].1, Source::Test);
}

#[test]
fn the_wake_phrase_is_removed_from_what_was_heard() {
    let mut rig = rig();
    *rig.engines.reply.lock().unwrap() = vec!["hey", "jarvis", "what", "time", "is", "it"];
    rig.settings(wake_on);
    rig.frames(&quiet(), 30);
    rig.frames(&wake_marker(), 1);
    rig.frames(&loud(), 40);
    rig.frames(&quiet(), 60);
    rig.pump();
    assert_eq!(
        rig.out.finals(),
        vec![("What time is it".to_string(), Source::Wake)]
    );
    assert!(rig
        .out
        .partials()
        .iter()
        .all(|p| !p.to_lowercase().contains("jarvis")));
}

#[test]
fn only_wake_turns_get_the_phrase_stripped() {
    let mut rig = rig();
    *rig.engines.reply.lock().unwrap() = vec!["jarvis", "is", "great"];
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&loud(), 5);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    rig.pump();
    assert_eq!(rig.out.finals()[0].0, "jarvis is great");
}

#[test]
fn speech_that_follows_the_wake_word_closely_is_not_lost() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.frames(&quiet(), 30);
    let before = rig.engines.pushes.load(Ordering::SeqCst);
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    let seeded = rig.engines.pushes.load(Ordering::SeqCst) - before;
    assert_eq!(seeded, 31);
}

#[test]
fn a_pause_right_after_the_wake_word_does_not_end_the_turn() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.frames(&wake_marker(), 1);
    rig.frames(&loud(), 8);
    rig.frames(&quiet(), 60);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    rig.frames(&loud(), 30);
    rig.frames(&quiet(), 50);
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    rig.pump();
    assert_eq!(rig.out.finals().len(), 1);
}

#[test]
fn silence_after_the_wake_word_gives_up_with_a_notice() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.frames(&wake_marker(), 1);
    rig.frames(&quiet(), 400);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert!(rig.out.notices().contains(&"no_speech".to_string()));
}

#[test]
fn recordings_are_kept_only_when_the_user_turned_that_on() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&loud(), 10);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    rig.pump();
    assert!(rig.out.recordings.lock().unwrap().is_empty());
    rig.settings(|s| s.keep_recordings = true);
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&loud(), 10);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    rig.pump();
    assert_eq!(*rig.out.recordings.lock().unwrap(), vec![3200]);
}

#[test]
fn changing_the_wake_phrase_rebuilds_the_detector() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.wake_phrase = "computer".into();
    });
    assert!(rig.out.last_state().wake_ready);
    rig.settings(|_| {});
    assert!(!rig.out.last_state().wake_ready);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn a_stuck_transcription_times_out() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    assert_eq!(rig.controller.phase(), Phase::Transcribing);
    if let Some(pending) = rig.controller.pending.as_mut() {
        pending.deadline = Instant::now() - Duration::from_secs(1);
    }
    rig.controller.handle(Msg::Tick);
    assert!(rig.out.notices().contains(&"stt_timeout".to_string()));
    assert_eq!(rig.controller.phase(), Phase::Off);
}

fn talk_turn(rig: &mut Rig) {
    rig.controller.handle(Msg::Arm);
    rig.controller.handle(Msg::Press(PressAction::BeginTalk));
    rig.frames(&loud(), 5);
    rig.controller.handle(Msg::Press(PressAction::EndTalk));
    rig.pump();
}

#[test]
fn the_language_the_recognizer_heard_rides_on_the_final_transcript() {
    let mut rig = rig();
    *rig.engines.reply.lock().unwrap() = vec!["apaga", "las", "luces"];
    *rig.engines.heard.lock().unwrap() = Some(Lang::Es);
    rig.settings(|_| {});
    talk_turn(&mut rig);
    assert_eq!(rig.out.languages(), vec![Lang::Es]);
    assert_eq!(rig.out.finals()[0].0, "apaga las luces");
}

#[test]
fn an_unsure_recognizer_falls_back_to_the_text_then_the_previous_turn_then_english() {
    let mut rig = rig();
    rig.settings(|_| {});
    *rig.engines.reply.lock().unwrap() = vec!["ok"];
    talk_turn(&mut rig);
    assert_eq!(rig.out.languages(), vec![Lang::En]);
    *rig.engines.reply.lock().unwrap() = vec!["hola", "qué", "hora", "es"];
    talk_turn(&mut rig);
    assert_eq!(rig.out.languages(), vec![Lang::En, Lang::Es]);
    *rig.engines.reply.lock().unwrap() = vec!["ok"];
    talk_turn(&mut rig);
    assert_eq!(rig.out.languages(), vec![Lang::En, Lang::Es, Lang::Es]);
    assert_eq!(
        *rig.engines.previous.lock().unwrap(),
        vec![Lang::En, Lang::En, Lang::Es]
    );
}

#[test]
fn a_spanish_reply_is_spoken_with_the_spanish_voice_of_the_multilingual_model() {
    let mut rig = rig();
    rig.settings(|s| {
        s.local_tts = "kokoro-en-fp32".into();
        s.local_tts_voice = 9;
    });
    rig.controller.handle(Msg::Speak {
        text: "Claro, señor, apago las luces.".into(),
        language: Some(Lang::Es),
    });
    rig.pump_until_idle_speaking();
    assert_eq!(
        *rig.engines.picks.lock().unwrap(),
        vec![("kokoro-multi-fp32".to_string(), 29, Lang::Es)]
    );
}

#[test]
fn an_english_reply_keeps_the_chosen_english_voice() {
    let mut rig = rig();
    rig.settings(|s| {
        s.local_tts = "kokoro-en-fp32".into();
        s.local_tts_voice = 9;
    });
    rig.controller.handle(Msg::Speak {
        text: "Right away, sir.".into(),
        language: Some(Lang::En),
    });
    rig.pump_until_idle_speaking();
    assert_eq!(
        *rig.engines.picks.lock().unwrap(),
        vec![("kokoro-en-fp32".to_string(), 9, Lang::En)]
    );
}

#[test]
fn on_the_multilingual_model_each_language_gets_its_own_voice_setting() {
    let mut rig = rig();
    rig.settings(|s| {
        s.local_tts = "kokoro-multi-fp32".into();
        s.english_voice = "am_adam".into();
        s.spanish_voice = "ef_dora".into();
    });
    rig.controller.handle(Msg::Speak {
        text: "Right away, sir.".into(),
        language: Some(Lang::En),
    });
    rig.pump_until_idle_speaking();
    rig.controller.handle(Msg::Speak {
        text: "Enseguida, señor.".into(),
        language: Some(Lang::Es),
    });
    rig.pump_until_idle_speaking();
    assert_eq!(
        *rig.engines.picks.lock().unwrap(),
        vec![
            ("kokoro-multi-fp32".to_string(), 11, Lang::En),
            ("kokoro-multi-fp32".to_string(), 28, Lang::Es)
        ]
    );
}

#[test]
fn a_reply_without_a_language_is_detected_from_its_text() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "Apaga las luces de la sala, por favor.".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    rig.controller.handle(Msg::Speak {
        text: "Open the calendar and tell me the time.".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    let langs: Vec<Lang> = rig
        .engines
        .picks
        .lock()
        .unwrap()
        .iter()
        .map(|p| p.2)
        .collect();
    assert_eq!(langs, vec![Lang::Es, Lang::En]);
}

#[test]
fn a_spanish_reply_without_the_multilingual_model_shows_one_notice_and_keeps_speaking() {
    let mut rig = rig();
    *rig.engines.installed.lock().unwrap() = vec!["piper-lessac".to_string()];
    rig.settings(|_| {});
    for _ in 0..2 {
        rig.controller.handle(Msg::Speak {
            text: "Claro, señor.".into(),
            language: Some(Lang::Es),
        });
        rig.pump_until_idle_speaking();
    }
    let notices = rig.out.notices();
    assert_eq!(
        notices
            .iter()
            .filter(|code| code.as_str() == "language_model_missing")
            .count(),
        1
    );
    let picks = rig.engines.picks.lock().unwrap().clone();
    assert_eq!(picks.len(), 2);
    assert!(picks.iter().all(|p| p.0 == "piper-lessac"));
}

#[test]
fn more_text_of_a_reply_keeps_the_language_of_the_first_part() {
    let mut rig = rig();
    rig.settings(|_| {});
    rig.controller.handle(Msg::Speak {
        text: "Claro, señor, ahora mismo.".into(),
        language: Some(Lang::Es),
    });
    rig.controller.handle(Msg::SpeakMore {
        text: "Open the file informe final.".into(),
        language: Some(Lang::Es),
    });
    for _ in 0..4 {
        rig.pump_until_idle_speaking();
    }
    let langs: Vec<Lang> = rig
        .engines
        .picks
        .lock()
        .unwrap()
        .iter()
        .map(|p| p.2)
        .collect();
    assert!(!langs.is_empty());
    assert!(langs.iter().all(|lang| *lang == Lang::Es));
}

#[test]
fn server_speech_asks_for_the_language_of_the_reply() {
    let mut rig = rig();
    rig.settings(|s| s.location = Location::Server);
    rig.controller.handle(Msg::Speak {
        text: "Claro, señor.".into(),
        language: Some(Lang::Es),
    });
    let sent = rig.sent();
    let request = sent
        .iter()
        .find(|m| m["type"] == "tts_request")
        .expect("a tts request");
    assert_eq!(request["language"], "es");
}

#[test]
fn hearing_spanish_gets_the_spanish_voice_ready_before_the_reply() {
    let mut rig = rig();
    *rig.engines.reply.lock().unwrap() = vec!["apaga", "las", "luces"];
    *rig.engines.heard.lock().unwrap() = Some(Lang::Es);
    rig.settings(|_| {});
    talk_turn(&mut rig);
    assert_eq!(
        *rig.engines.warmed.lock().unwrap(),
        vec![("kokoro-multi-fp32".to_string(), 29, Lang::Es)]
    );
}

#[test]
fn hearing_english_warms_the_chosen_english_voice() {
    let mut rig = rig();
    rig.settings(|s| {
        s.local_tts = "kokoro-en-fp32".into();
        s.local_tts_voice = 9;
    });
    talk_turn(&mut rig);
    assert_eq!(
        *rig.engines.warmed.lock().unwrap(),
        vec![("kokoro-en-fp32".to_string(), 9, Lang::En)]
    );
}

#[test]
fn a_missing_multilingual_voice_is_not_warmed() {
    let mut rig = rig();
    *rig.engines.heard.lock().unwrap() = Some(Lang::Es);
    *rig.engines.reply.lock().unwrap() = vec!["hola", "qué", "hora", "es"];
    *rig.engines.installed.lock().unwrap() = vec!["piper-lessac".to_string()];
    rig.settings(|_| {});
    talk_turn(&mut rig);
    assert!(rig.engines.warmed.lock().unwrap().is_empty());
}

fn always_on(settings: &mut VoiceSettings) {
    settings.wake_enabled = true;
    settings.follow_up_mode = FollowUpMode::Always;
}

fn ask_rig() -> Rig {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(wake_on);
    rig
}

fn follow_rig() -> Rig {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(always_on);
    rig
}

fn spoken_reply(rig: &mut Rig, text: &str) {
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::Speak {
        text: text.into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
}

fn flagged_reply(rig: &mut Rig, text: &str, expects: bool) {
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::Speak {
        text: text.into(),
        language: None,
    });
    rig.controller.handle(Msg::ReplyExpects(expects));
    rig.pump_until_idle_speaking();
}

fn wake_turn(rig: &mut Rig) {
    rig.frames(&quiet(), 15);
    rig.frames(&wake_marker(), 1);
    rig.frames(&loud(), 30);
    rig.frames(&quiet(), 50);
    rig.pump();
}

fn follow_up_turn(rig: &mut Rig) {
    rig.frames(&quiet(), 15);
    rig.frames(&loud(), 30);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    rig.frames(&quiet(), 60);
    rig.pump();
}

#[test]
fn a_window_opens_after_the_reply_to_a_spoken_request() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    assert!(rig.out.last_state().mic_live);
    assert_eq!(rig.out.last_state().phase, Phase::FollowUp);
}

#[test]
fn a_typed_request_does_not_open_a_window() {
    let mut rig = follow_rig();
    rig.controller.handle(Msg::TurnOrigin { spoken: false });
    rig.controller.handle(Msg::Speak {
        text: "Typed answer.".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn a_reply_nobody_asked_for_by_voice_does_not_open_a_window() {
    let mut rig = follow_rig();
    rig.controller.handle(Msg::Speak {
        text: "Your briefing.".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_window_stays_off_when_the_setting_is_off() {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.follow_up_mode = FollowUpMode::Always;
        s.follow_up = false;
    });
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn a_conversation_the_owner_started_opens_the_window_at_any_hour() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn a_mic_started_question_opens_the_window_when_jarvis_asks() {
    let mut rig = question_rig();
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::SpeakMore {
        text: "¿A qué hora quiere la alarma?".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn speech_in_the_window_starts_a_turn_without_the_wake_word() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    follow_up_turn(&mut rig);
    assert_eq!(
        rig.out.finals(),
        vec![("what time is it".to_string(), Source::Wake)]
    );
    assert!(rig.out.notices().is_empty());
}

#[test]
fn the_window_closes_silently_when_nothing_is_said() {
    let mut rig = rig();
    rig.controller
        .tune_follow_up(Duration::ZERO, Some(Duration::from_millis(40)));
    rig.settings(always_on);
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    rig.frames(&quiet(), 20);
    std::thread::sleep(Duration::from_millis(80));
    rig.controller.handle(Msg::Tick);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert!(rig.out.notices().is_empty());
    assert!(rig.out.finals().is_empty());
    assert_eq!(rig.mic_live(), 1);
}

#[test]
fn a_closed_window_stays_closed_until_the_next_spoken_request() {
    let mut rig = rig();
    rig.controller
        .tune_follow_up(Duration::ZERO, Some(Duration::from_millis(30)));
    rig.settings(always_on);
    spoken_reply(&mut rig, "It is noon.");
    std::thread::sleep(Duration::from_millis(60));
    rig.controller.handle(Msg::Tick);
    rig.controller.handle(Msg::Speak {
        text: "A late announcement.".into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_reply_echo_cannot_trigger_the_window() {
    let mut rig = rig();
    rig.settings(always_on);
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    rig.frames(&loud(), 40);
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    assert!(rig.out.finals().is_empty());
}

#[test]
fn the_window_does_not_open_while_the_reply_is_still_playing() {
    let mut rig = follow_rig();
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::Speak {
        text: "A long answer.".into(),
        language: None,
    });
    rig.pump();
    assert_eq!(rig.controller.phase(), Phase::Speaking);
    rig.frames(&loud(), 30);
    assert_eq!(rig.controller.phase(), Phase::Speaking);
}

#[test]
fn follow_ups_chain_up_to_the_limit() {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.follow_up_mode = FollowUpMode::Always;
        s.follow_up_chain = 2;
    });
    spoken_reply(&mut rig, "One.");
    for round in 0..2 {
        assert_eq!(rig.controller.phase(), Phase::FollowUp, "round {round}");
        follow_up_turn(&mut rig);
        spoken_reply(&mut rig, "Another.");
    }
    assert_eq!(rig.out.finals().len(), 2);
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn a_new_wake_word_turn_starts_the_chain_again() {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.follow_up_mode = FollowUpMode::Always;
        s.follow_up_chain = 1;
    });
    spoken_reply(&mut rig, "One.");
    follow_up_turn(&mut rig);
    spoken_reply(&mut rig, "Two.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
    wake_turn(&mut rig);
    spoken_reply(&mut rig, "Three.");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn a_reply_that_asks_a_question_keeps_the_window_open_longer() {
    let mut rig = rig();
    rig.controller
        .tune_follow_up(Duration::ZERO, Some(Duration::from_millis(30)));
    rig.settings(always_on);
    spoken_reply(&mut rig, "Shall I open it?");
    std::thread::sleep(Duration::from_millis(80));
    rig.controller.handle(Msg::Tick);
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn cancelling_closes_the_window() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    rig.controller.handle(Msg::Cancel);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert!(rig.out.notices().is_empty());
    rig.frames(&loud(), 20);
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn stopping_the_reply_means_no_window() {
    let mut rig = follow_rig();
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::Speak {
        text: "A long answer.".into(),
        language: None,
    });
    rig.controller.handle(Msg::StopSpeaking);
    rig.pump_until_idle_speaking();
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn pausing_closes_the_window() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    rig.controller.handle(Msg::Paused(true));
    assert_eq!(rig.controller.phase(), Phase::Off);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn the_window_works_without_the_wake_word_when_the_mic_was_used() {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(|s| s.follow_up_mode = FollowUpMode::Always);
    assert_eq!(rig.mic_live(), 0);
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    assert_eq!(rig.mic_live(), 1);
    rig.controller.handle(Msg::Cancel);
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn an_empty_follow_up_is_dropped_without_a_notice() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    *rig.engines.reply.lock().unwrap() = vec![];
    follow_up_turn(&mut rig);
    assert!(rig.out.finals().is_empty());
    assert!(rig.out.notices().is_empty());
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_language_of_the_last_turn_carries_into_the_follow_up() {
    let mut rig = follow_rig();
    *rig.engines.heard.lock().unwrap() = Some(Lang::Es);
    wake_turn(&mut rig);
    spoken_reply(&mut rig, "Son las doce.");
    follow_up_turn(&mut rig);
    let previous = rig.engines.previous.lock().unwrap().clone();
    assert_eq!(previous.last(), Some(&Lang::Es));
    assert_eq!(rig.out.languages().last(), Some(&Lang::Es));
}

#[test]
fn a_statement_does_not_open_a_window_by_default() {
    let mut rig = ask_rig();
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
    spoken_reply(&mut rig, "Done, the light is off.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn a_question_opens_the_window_in_both_languages() {
    let mut rig = ask_rig();
    spoken_reply(&mut rig, "Shall I open it?");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    rig.controller.handle(Msg::Cancel);
    spoken_reply(&mut rig, "¿Quieres que lo abra?");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn the_model_flag_opens_the_window_after_a_statement() {
    let mut rig = ask_rig();
    flagged_reply(
        &mut rig,
        "I found two lamps, the desk one or the floor one",
        true,
    );
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn the_model_flag_in_spanish_opens_the_window() {
    let mut rig = ask_rig();
    flagged_reply(
        &mut rig,
        "Hay dos lámparas, la del escritorio o la del suelo",
        true,
    );
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn no_flag_keeps_the_window_shut_even_if_the_text_ends_with_a_question_mark() {
    let mut rig = ask_rig();
    flagged_reply(&mut rig, "Shall I open it?", false);
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_question_mark_is_only_a_fallback_when_the_server_sends_no_flag() {
    let mut rig = ask_rig();
    spoken_reply(&mut rig, "Shall I open it?");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    rig.controller.handle(Msg::Cancel);
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_flag_of_one_reply_does_not_leak_into_the_next() {
    let mut rig = ask_rig();
    flagged_reply(&mut rig, "Which one do you want", true);
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    rig.controller.handle(Msg::Cancel);
    spoken_reply(&mut rig, "It is noon.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_window_closes_by_itself_while_the_mic_keeps_streaming() {
    let mut rig = rig();
    rig.controller
        .tune_follow_up(Duration::ZERO, Some(Duration::from_millis(40)));
    rig.settings(wake_on);
    spoken_reply(&mut rig, "Shall I open it?");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    std::thread::sleep(Duration::from_millis(80));
    rig.frames(&quiet(), 1);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    rig.frames(&loud(), 60);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert!(rig.out.finals().is_empty());
}

#[test]
fn a_short_burst_of_noise_does_not_start_a_turn() {
    let mut rig = ask_rig();
    spoken_reply(&mut rig, "Shall I open it?");
    rig.frames(&quiet(), 15);
    rig.frames(&loud(), 10);
    rig.frames(&quiet(), 10);
    rig.frames(&loud(), 10);
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn sustained_speech_starts_the_turn() {
    let mut rig = ask_rig();
    spoken_reply(&mut rig, "Shall I open it?");
    follow_up_turn(&mut rig);
    assert_eq!(
        rig.out.finals(),
        vec![("what time is it".to_string(), Source::Wake)]
    );
}

#[test]
fn filler_and_single_words_are_not_sent_to_the_model() {
    for words in [
        vec!["uh"],
        vec!["hmm"],
        vec!["weather"],
        vec!["thank", "you"],
    ] {
        let mut rig = ask_rig();
        spoken_reply(&mut rig, "Shall I open it?");
        *rig.engines.reply.lock().unwrap() = words;
        follow_up_turn(&mut rig);
        assert!(rig.out.finals().is_empty());
        assert!(rig.out.notices().is_empty());
        assert_eq!(rig.controller.phase(), Phase::Armed);
    }
}

#[test]
fn a_yes_or_no_answers_a_question() {
    for word in ["yes", "no", "sí"] {
        let mut rig = ask_rig();
        spoken_reply(&mut rig, "Shall I open it?");
        *rig.engines.reply.lock().unwrap() = vec![word];
        follow_up_turn(&mut rig);
        assert_eq!(rig.out.finals(), vec![(word.to_string(), Source::Wake)]);
    }
}

#[test]
fn a_lone_yes_after_a_statement_is_dropped() {
    let mut rig = follow_rig();
    spoken_reply(&mut rig, "It is noon.");
    *rig.engines.reply.lock().unwrap() = vec!["yes"];
    follow_up_turn(&mut rig);
    assert!(rig.out.finals().is_empty());
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn the_chain_only_continues_when_the_next_reply_asks_again() {
    let mut rig = ask_rig();
    spoken_reply(&mut rig, "Shall I open it?");
    follow_up_turn(&mut rig);
    spoken_reply(&mut rig, "Opened.");
    assert_eq!(rig.controller.phase(), Phase::Armed);
    rig.frames(&quiet(), 15);
    rig.frames(&loud(), 30);
    assert_eq!(rig.controller.phase(), Phase::Armed);

    let mut rig = ask_rig();
    spoken_reply(&mut rig, "Shall I open it?");
    follow_up_turn(&mut rig);
    spoken_reply(&mut rig, "Which one?");
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn a_confident_hit_starts_the_turn_at_once() {
    let mut rig = rig();
    rig.settings(wake_on);
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
}

#[test]
fn a_borderline_hit_is_checked_by_speech_recognition_and_accepted() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(wake_on);
    *rig.engines.reply.lock().unwrap() = vec!["hey", "jarvis"];
    rig.frames(&loud(), 30);
    rig.frames(&[9998; 320], 1);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    rig.pump();
    assert_eq!(rig.controller.phase(), Phase::Listening);
    assert_eq!(rig.out.last_state().source, Some(Source::Wake));
}

#[test]
fn a_borderline_hit_the_check_does_not_confirm_is_dropped() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(wake_on);
    *rig.engines.reply.lock().unwrap() = vec!["pass", "the", "salt"];
    rig.frames(&loud(), 30);
    rig.frames(&[9998; 320], 1);
    rig.pump();
    assert_eq!(rig.controller.phase(), Phase::Armed);
    assert!(rig.out.finals().is_empty());
    assert!(rig.out.notices().is_empty());
}

#[test]
fn audio_during_the_check_is_kept_for_the_request() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(wake_on);
    *rig.engines.reply.lock().unwrap() = vec!["jarvis"];
    rig.frames(&loud(), 30);
    rig.frames(&[9998; 320], 1);
    rig.frames(&loud(), 10);
    rig.pump();
    assert_eq!(rig.controller.phase(), Phase::Listening);
}

#[test]
fn without_local_recognition_a_borderline_hit_needs_a_higher_score() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.location = Location::Server;
    });
    rig.frames(&loud(), 30);
    rig.frames(&[9998; 320], 1);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    rig.frames(&loud(), 30);
    rig.frames(&[9997; 320], 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
}

#[test]
fn turning_the_check_off_skips_the_transcription() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.wake_verify = false;
    });
    rig.frames(&loud(), 30);
    rig.frames(&[9997; 320], 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
    assert_eq!(rig.engines.sessions.load(Ordering::SeqCst), 1);
}

#[test]
fn the_wake_test_reports_scores_and_detections_without_starting_a_turn() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(|_| {});
    assert_eq!(rig.mic_live(), 0);
    rig.controller.handle(Msg::WakeTest(true));
    assert_eq!(rig.mic_live(), 1);
    rig.frames(&quiet(), 3);
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    let events = rig.out.events.lock().unwrap().clone();
    assert!(events
        .iter()
        .any(|e| matches!(e, Event::WakeScore { low, high, .. } if *low == 0.18 && *high == 0.55)));
    assert!(events
        .iter()
        .any(|e| matches!(e, Event::WakeHeard { outcome, .. } if outcome == "confident")));
    rig.controller.handle(Msg::WakeTest(false));
    assert_eq!(rig.mic_live(), 0);
}

#[test]
fn a_continuous_detector_hears_every_frame_without_the_gate() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(wake_on);
    rig.frames(&quiet(), 200);
    rig.frames(&wake_marker(), 1);
    assert_eq!(rig.controller.phase(), Phase::Listening);
}

#[test]
fn a_rejected_check_shows_up_in_the_test_with_what_was_heard() {
    let mut rig = rig();
    rig.engines.continuous.store(true, Ordering::SeqCst);
    rig.settings(|_| {});
    rig.controller.handle(Msg::WakeTest(true));
    *rig.engines.reply.lock().unwrap() = vec!["nothing", "here"];
    rig.frames(&[9998; 320], 1);
    rig.pump();
    let events = rig.out.events.lock().unwrap().clone();
    assert!(events.iter().any(|e| matches!(
        e,
        Event::WakeHeard { outcome, heard: Some(text), .. } if outcome == "rejected" && text == "nothing here"
    )));
}

#[test]
fn changing_the_detector_or_calibration_rebuilds_it() {
    let mut rig = rig();
    rig.settings(wake_on);
    let before = rig.out.last_state().wake_ready;
    assert!(before);
    rig.settings(|s| {
        s.wake_enabled = true;
        s.wake_owner_peak = Some(0.2);
    });
    assert!(rig.out.last_state().wake_ready);
}

fn question_rig() -> Rig {
    let mut rig = rig();
    rig.controller.tune_follow_up(Duration::ZERO, None);
    rig.settings(|s| {
        always_on(s);
        s.follow_up_mode = FollowUpMode::Question;
    });
    rig
}

fn chunked_reply(rig: &mut Rig, chunks: &[&str], expects: Option<bool>) {
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::SpeakMore {
        text: chunks[0].into(),
        language: None,
    });
    rig.pump_until_idle_speaking();
    for chunk in &chunks[1..] {
        rig.controller.handle(Msg::SpeakMore {
            text: (*chunk).into(),
            language: None,
        });
        if let Some(expects) = expects {
            rig.controller.handle(Msg::ReplyExpects(expects));
        }
        rig.pump_until_idle_speaking();
    }
}

#[test]
fn the_flag_survives_playback_draining_between_chunks() {
    let mut rig = question_rig();
    rig.controller.handle(Msg::TurnOrigin { spoken: true });
    rig.controller.handle(Msg::SpeakMore {
        text: "Con gusto, señor.".into(),
        language: None,
    });
    rig.controller.handle(Msg::SpeakMore {
        text: "Con eso la programo como recordatorio.".into(),
        language: None,
    });
    rig.controller.handle(Msg::ReplyExpects(true));
    for _ in 0..4 {
        rig.pump_until_idle_speaking();
    }
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn the_flag_arriving_before_the_last_chunk_is_spoken_still_opens_the_window() {
    let mut rig = question_rig();
    chunked_reply(
        &mut rig,
        &["Con gusto, señor.", "Con eso la programo."],
        Some(true),
    );
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn a_false_flag_keeps_the_window_shut_even_after_a_question() {
    let mut rig = question_rig();
    chunked_reply(
        &mut rig,
        &["¿A qué hora quiere la alarma?", "Con eso la programo."],
        Some(false),
    );
    assert_eq!(rig.controller.phase(), Phase::Armed);
}

#[test]
fn a_question_before_the_last_sentence_opens_the_window_without_a_flag() {
    let mut rig = question_rig();
    chunked_reply(
        &mut rig,
        &[
            "Con gusto, señor. ¿A qué hora quiere la alarma?",
            "Con eso la programo como recordatorio.",
        ],
        None,
    );
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn a_flag_that_arrives_after_playback_ended_opens_the_window() {
    let mut rig = question_rig();
    chunked_reply(&mut rig, &["Hecho.", "Listo."], None);
    assert_eq!(rig.controller.phase(), Phase::Armed);
    rig.controller.handle(Msg::ReplyExpects(true));
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
}

#[test]
fn a_new_request_does_not_inherit_the_previous_flag() {
    let mut rig = question_rig();
    chunked_reply(&mut rig, &["¿Cuál?", "Dígame."], Some(true));
    assert_eq!(rig.controller.phase(), Phase::FollowUp);
    rig.controller.handle(Msg::StopSpeaking);
    rig.controller.handle(Msg::Listen);
    rig.controller.handle(Msg::Cancel);
    chunked_reply(&mut rig, &["Son las doce.", "Es mediodía."], None);
    assert_eq!(rig.controller.phase(), Phase::Armed);
}
