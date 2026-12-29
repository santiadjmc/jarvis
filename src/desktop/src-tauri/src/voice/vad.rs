use std::collections::VecDeque;

use super::pcm::rms;

const FRAME_MS: u32 = 20;
const MIN_THRESHOLD: f32 = 0.012;
const FLOOR_RATIO: f32 = 3.0;
const FLOOR_PERCENTILE: usize = 25;
const FLOOR_WINDOW: usize = 150;
const FLOOR_MIN_FRAMES: usize = 15;
const MAX_THRESHOLD: f32 = 0.15;
const RESUME_MS: u32 = 60;
const PEAK_RATIO: f32 = 0.3;
const PEAK_DECAY: f32 = 0.99;
const STEADY_MS: u32 = 2_000;
const STEADY_SPREAD: f32 = 1.8;
const STEADY_SLACK: f32 = 0.003;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Endpoint {
    Waiting,
    Speaking,
    Ended,
    NoSpeech,
    TooLong,
}

#[derive(Debug, Clone, Copy)]
pub struct EndpointConfig {
    pub start_timeout_ms: u32,
    pub end_silence_ms: u32,
    pub min_speech_ms: u32,
    pub max_ms: u32,
    pub settle_ms: u32,
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            start_timeout_ms: 4_000,
            end_silence_ms: 900,
            min_speech_ms: 160,
            max_ms: 30_000,
            settle_ms: 0,
        }
    }
}

#[derive(Debug)]
pub struct Endpointer {
    config: EndpointConfig,
    floor: f32,
    history: VecDeque<f32>,
    elapsed_ms: u32,
    speech_ms: u32,
    silence_ms: u32,
    voiced_run_ms: u32,
    peak: f32,
    recent: VecDeque<f32>,
    speaking: bool,
    verdict: Endpoint,
}

impl Endpointer {
    pub fn new(config: EndpointConfig) -> Self {
        Self {
            config,
            floor: 0.004,
            history: VecDeque::new(),
            elapsed_ms: 0,
            speech_ms: 0,
            silence_ms: 0,
            voiced_run_ms: 0,
            peak: 0.0,
            recent: VecDeque::new(),
            speaking: false,
            verdict: Endpoint::Waiting,
        }
    }

    pub fn threshold(&self) -> f32 {
        let base = (self.floor * FLOOR_RATIO).clamp(MIN_THRESHOLD, MAX_THRESHOLD);
        if self.speaking {
            base.max(self.peak * PEAK_RATIO)
        } else {
            base
        }
    }

    pub fn calibrate(&mut self, frame: &[i16]) {
        self.track_floor(rms(frame));
    }

    fn track_floor(&mut self, level: f32) {
        self.history.push_back(level);
        while self.history.len() > FLOOR_WINDOW {
            self.history.pop_front();
        }
        if self.history.len() < FLOOR_MIN_FRAMES {
            return;
        }
        let mut sorted: Vec<f32> = self.history.iter().copied().collect();
        sorted.sort_by(|a, b| a.total_cmp(b));
        self.floor = sorted[sorted.len() * FLOOR_PERCENTILE / 100];
    }

    fn steady(&mut self, level: f32) -> bool {
        let window = (STEADY_MS / FRAME_MS) as usize;
        self.recent.push_back(level);
        while self.recent.len() > window {
            self.recent.pop_front();
        }
        if self.recent.len() < window {
            return false;
        }
        let (low, high) = self
            .recent
            .iter()
            .fold((f32::MAX, 0.0_f32), |(low, high), v| {
                (low.min(*v), high.max(*v))
            });
        high <= low * STEADY_SPREAD + STEADY_SLACK
    }

    #[cfg(test)]
    pub fn state(&self) -> Endpoint {
        self.verdict
    }

    #[cfg(test)]
    pub fn speech_ms(&self) -> u32 {
        self.speech_ms
    }

    pub fn feed(&mut self, frame: &[i16]) -> Endpoint {
        if matches!(
            self.verdict,
            Endpoint::Ended | Endpoint::NoSpeech | Endpoint::TooLong
        ) {
            return self.verdict;
        }
        let level = rms(frame);
        self.elapsed_ms += FRAME_MS;
        let settled = self.elapsed_ms > self.config.settle_ms;
        let calibrated = self.speaking || self.history.len() >= FLOOR_MIN_FRAMES;
        let voiced = settled && calibrated && level > self.threshold();
        if settled && !self.speaking {
            self.track_floor(level);
        }
        if self.speaking && self.steady(level) {
            self.silence_ms = self.config.end_silence_ms;
            self.voiced_run_ms = 0;
        } else if voiced {
            self.voiced_run_ms += FRAME_MS;
            self.peak = level.max(self.peak * PEAK_DECAY);
            if self.speaking {
                if self.voiced_run_ms >= RESUME_MS {
                    self.silence_ms = 0;
                    self.speech_ms += FRAME_MS;
                } else {
                    self.silence_ms += FRAME_MS;
                }
            } else if self.voiced_run_ms >= self.config.min_speech_ms {
                self.speaking = true;
                self.speech_ms += self.voiced_run_ms;
            }
        } else {
            self.voiced_run_ms = 0;
            if self.speaking {
                self.silence_ms += FRAME_MS;
            }
        }
        self.verdict = if self.elapsed_ms >= self.config.max_ms {
            Endpoint::TooLong
        } else if self.speaking && self.silence_ms >= self.config.end_silence_ms {
            Endpoint::Ended
        } else if !self.speaking && self.elapsed_ms >= self.config.start_timeout_ms {
            Endpoint::NoSpeech
        } else if self.speaking {
            Endpoint::Speaking
        } else {
            Endpoint::Waiting
        };
        self.verdict
    }
}

#[derive(Debug)]
pub struct Gate {
    floor: f32,
    hang_ms: u32,
    open_ms: u32,
}

impl Default for Gate {
    fn default() -> Self {
        Self {
            floor: 0.004,
            hang_ms: 1_200,
            open_ms: 0,
        }
    }
}

impl Gate {
    pub fn above(&mut self, frame: &[i16]) -> bool {
        let level = rms(frame);
        let threshold = (self.floor * 2.5).max(0.006);
        if level > threshold {
            return true;
        }
        self.floor = (self.floor * 0.98 + level * 0.02).min(0.05);
        false
    }

    pub fn pass(&mut self, frame: &[i16]) -> bool {
        let level = rms(frame);
        let threshold = (self.floor * 2.5).max(0.006);
        if level > threshold {
            self.open_ms = self.hang_ms;
        } else {
            self.floor = (self.floor * 0.98 + level * 0.02).min(0.05);
            self.open_ms = self.open_ms.saturating_sub(FRAME_MS);
        }
        self.open_ms > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::pcm::FRAME_SAMPLES;

    fn quiet() -> Vec<i16> {
        vec![20; FRAME_SAMPLES]
    }

    fn loud() -> Vec<i16> {
        (0..FRAME_SAMPLES)
            .map(|i| if i % 2 == 0 { 6000 } else { -6000 })
            .collect()
    }

    fn feed(endpointer: &mut Endpointer, frame: &[i16], count: u32) -> Endpoint {
        let mut last = endpointer.state();
        for _ in 0..count {
            last = endpointer.feed(frame);
        }
        last
    }

    #[test]
    fn ends_after_speech_followed_by_silence() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        assert_eq!(feed(&mut endpointer, &quiet(), 10), Endpoint::Waiting);
        assert_eq!(feed(&mut endpointer, &loud(), 30), Endpoint::Speaking);
        assert_eq!(feed(&mut endpointer, &quiet(), 20), Endpoint::Speaking);
        assert_eq!(feed(&mut endpointer, &quiet(), 40), Endpoint::Ended);
        assert!(endpointer.speech_ms() >= 400);
    }

    #[test]
    fn gives_up_when_nobody_speaks() {
        let mut endpointer = Endpointer::new(EndpointConfig {
            start_timeout_ms: 1000,
            ..EndpointConfig::default()
        });
        assert_eq!(feed(&mut endpointer, &quiet(), 49), Endpoint::Waiting);
        assert_eq!(feed(&mut endpointer, &quiet(), 1), Endpoint::NoSpeech);
        assert_eq!(feed(&mut endpointer, &loud(), 5), Endpoint::NoSpeech);
    }

    #[test]
    fn the_tail_of_the_wake_word_does_not_count_as_the_question() {
        let mut endpointer = Endpointer::new(EndpointConfig {
            settle_ms: 600,
            ..EndpointConfig::default()
        });
        feed(&mut endpointer, &loud(), 20);
        assert_eq!(feed(&mut endpointer, &quiet(), 60), Endpoint::Waiting);
        assert_eq!(feed(&mut endpointer, &loud(), 30), Endpoint::Speaking);
        assert_eq!(feed(&mut endpointer, &quiet(), 50), Endpoint::Ended);
    }

    #[test]
    fn continuous_speech_after_the_wake_word_is_still_heard() {
        let mut endpointer = Endpointer::new(EndpointConfig {
            settle_ms: 600,
            ..EndpointConfig::default()
        });
        assert_eq!(feed(&mut endpointer, &loud(), 80), Endpoint::Speaking);
        assert_eq!(feed(&mut endpointer, &quiet(), 50), Endpoint::Ended);
    }

    #[test]
    fn ignores_a_click_shorter_than_the_minimum_speech() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        feed(&mut endpointer, &loud(), 3);
        assert_eq!(feed(&mut endpointer, &quiet(), 10), Endpoint::Waiting);
    }

    #[test]
    fn stops_at_the_maximum_length() {
        let mut endpointer = Endpointer::new(EndpointConfig {
            max_ms: 2000,
            ..EndpointConfig::default()
        });
        assert_eq!(feed(&mut endpointer, &loud(), 100), Endpoint::TooLong);
    }

    #[test]
    fn a_brief_pause_does_not_end_the_phrase() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        feed(&mut endpointer, &loud(), 25);
        feed(&mut endpointer, &quiet(), 20);
        assert_eq!(feed(&mut endpointer, &loud(), 10), Endpoint::Speaking);
    }

    #[test]
    fn the_threshold_follows_a_noisy_room() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        let before = endpointer.threshold();
        let noise: Vec<i16> = (0..FRAME_SAMPLES)
            .map(|i| if i % 2 == 0 { 300 } else { -300 })
            .collect();
        feed(&mut endpointer, &noise, 100);
        assert!(endpointer.threshold() >= before);
    }

    fn hum() -> Vec<i16> {
        (0..FRAME_SAMPLES)
            .map(|i| if i % 2 == 0 { 1500 } else { -1500 })
            .collect()
    }

    fn swell(index: u32) -> Vec<i16> {
        let amplitude = if index % 50 < 45 { 6000 } else { 2500 };
        (0..FRAME_SAMPLES)
            .map(|i| if i % 2 == 0 { amplitude } else { -amplitude })
            .collect()
    }

    #[test]
    fn a_noise_floor_above_the_threshold_does_not_keep_the_turn_open() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        assert_eq!(feed(&mut endpointer, &loud(), 30), Endpoint::Speaking);
        let mut verdict = Endpoint::Speaking;
        let mut frames = 0;
        while verdict == Endpoint::Speaking && frames < 200 {
            verdict = endpointer.feed(&hum());
            frames += 1;
        }
        assert_eq!(verdict, Endpoint::Ended);
        assert!(frames <= 50, "{frames}");
    }

    #[test]
    fn a_steady_hum_from_the_start_is_not_mistaken_for_speech() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        let mut verdict = Endpoint::Waiting;
        let mut frames = 0;
        while verdict == Endpoint::Waiting && frames < 1_500 {
            verdict = endpointer.feed(&hum());
            frames += 1;
        }
        assert_eq!(verdict, Endpoint::NoSpeech);
        assert!((150..=210).contains(&frames), "{frames}");
    }

    #[test]
    fn the_maximum_length_ends_varying_speech() {
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        let mut verdict = Endpoint::Waiting;
        for index in 0..1_500 {
            verdict = endpointer.feed(&swell(index));
        }
        assert_eq!(verdict, Endpoint::TooLong);
    }

    struct Room {
        state: u64,
    }

    impl Room {
        fn new() -> Self {
            Self {
                state: 0x9E37_79B9_7F4A_7C15,
            }
        }

        fn next(&mut self) -> f32 {
            self.state ^= self.state << 13;
            self.state ^= self.state >> 7;
            self.state ^= self.state << 17;
            (self.state >> 40) as f32 / (1u64 << 24) as f32
        }

        fn frame(&mut self, level: f32) -> Vec<i16> {
            let peak = level * 3.0_f32.sqrt() * 32768.0;
            (0..FRAME_SAMPLES)
                .map(|_| ((self.next() * 2.0 - 1.0) * peak) as i16)
                .collect()
        }

        fn hiss(&mut self) -> Vec<i16> {
            let burst = self.next() < 0.04;
            let level = 0.03 + 0.08 * self.next();
            self.frame(if burst { 0.25 } else { level })
        }

        fn speech(&mut self, index: u32) -> Vec<i16> {
            let level = if index % 17 < 3 { 0.07 } else { 0.2 };
            self.frame(level)
        }
    }

    #[test]
    fn a_hot_room_with_nobody_talking_gives_up_in_about_four_seconds() {
        let mut room = Room::new();
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        let mut frames = 0;
        let mut verdict = Endpoint::Waiting;
        while verdict == Endpoint::Waiting && frames < 1_000 {
            verdict = endpointer.feed(&room.hiss());
            frames += 1;
        }
        assert_eq!(verdict, Endpoint::NoSpeech);
        assert!((150..=210).contains(&frames), "{frames}");
    }

    #[test]
    fn speech_over_a_hot_room_ends_within_two_seconds_of_stopping() {
        let mut room = Room::new();
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        for _ in 0..40 {
            assert_eq!(endpointer.feed(&room.hiss()), Endpoint::Waiting);
        }
        let mut verdict = Endpoint::Waiting;
        for index in 0..120 {
            verdict = endpointer.feed(&room.speech(index));
        }
        assert_eq!(verdict, Endpoint::Speaking);
        let mut frames = 0;
        while verdict == Endpoint::Speaking && frames < 400 {
            verdict = endpointer.feed(&room.hiss());
            frames += 1;
        }
        assert_eq!(verdict, Endpoint::Ended);
        assert!((40..=100).contains(&frames), "{frames}");
    }

    #[test]
    fn speech_that_starts_right_away_is_still_heard_over_a_hot_room() {
        let mut room = Room::new();
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        let mut verdict = Endpoint::Waiting;
        for index in 0..100 {
            verdict = endpointer.feed(&room.speech(index));
        }
        assert_eq!(verdict, Endpoint::Speaking);
        for _ in 0..100 {
            verdict = endpointer.feed(&room.hiss());
        }
        assert_eq!(verdict, Endpoint::Ended);
    }

    #[test]
    fn a_calibrated_floor_lets_speech_start_at_once() {
        let mut room = Room::new();
        let mut endpointer = Endpointer::new(EndpointConfig::default());
        for _ in 0..60 {
            endpointer.calibrate(&room.hiss());
        }
        let mut frames = 0;
        let mut verdict = Endpoint::Waiting;
        while verdict == Endpoint::Waiting && frames < 100 {
            verdict = endpointer.feed(&room.speech(3 + frames));
            frames += 1;
        }
        assert_eq!(verdict, Endpoint::Speaking);
        assert!(frames <= 10, "{frames}");
    }

    #[test]
    fn the_gate_opens_on_sound_and_closes_after_the_hang_time() {
        let mut gate = Gate::default();
        for _ in 0..20 {
            assert!(!gate.pass(&quiet()));
        }
        assert!(gate.pass(&loud()));
        assert!(gate.pass(&quiet()));
        let mut open = 0;
        for _ in 0..100 {
            if gate.pass(&quiet()) {
                open += 1;
            }
        }
        assert!((50..=70).contains(&open), "{open}");
    }
}
