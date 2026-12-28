use std::time::{Duration, Instant};

pub const ECHO_HOLDOFF: Duration = Duration::from_millis(600);
pub const QUESTION_EXTRA: Duration = Duration::from_secs(4);
pub const ORIGIN_TTL: Duration = Duration::from_secs(180);
pub const ONSET_FRAMES: u32 = 6;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Config {
    pub enabled: bool,
    pub window: Duration,
    pub holdoff: Duration,
    pub chain: u8,
}

#[derive(Debug)]
struct Window {
    listen_from: Instant,
    deadline: Instant,
    onset: u32,
}

#[derive(Debug, Default)]
pub struct FollowUp {
    origin: Option<Instant>,
    used: u8,
    window: Option<Window>,
    starting: bool,
}

pub fn ends_with_question(text: &str) -> bool {
    text.trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | '”' | '’'))
        .ends_with('?')
}

impl FollowUp {
    pub fn note_turn(&mut self, spoken: bool, now: Instant) {
        self.window = None;
        if spoken {
            self.origin = Some(now);
        } else {
            self.origin = None;
            self.used = 0;
        }
    }

    pub fn open(&mut self, now: Instant, config: &Config, question: bool, quiet: bool) -> bool {
        self.window = None;
        let fresh = self
            .origin
            .is_some_and(|at| now.duration_since(at) <= ORIGIN_TTL);
        if !config.enabled || quiet || !fresh || self.used >= config.chain {
            return false;
        }
        let length = config.window
            + if question {
                QUESTION_EXTRA
            } else {
                Duration::ZERO
            };
        self.window = Some(Window {
            listen_from: now + config.holdoff,
            deadline: now + config.holdoff + length,
            onset: 0,
        });
        true
    }

    pub fn is_open(&self) -> bool {
        self.window.is_some()
    }

    pub fn listening(&self, now: Instant) -> bool {
        self.window.as_ref().is_some_and(|w| now >= w.listen_from)
    }

    pub fn hear(&mut self, now: Instant, loud: bool) -> bool {
        let Some(window) = self.window.as_mut() else {
            return false;
        };
        if now < window.listen_from {
            window.onset = 0;
            return false;
        }
        if loud {
            window.onset += 1;
        } else {
            window.onset = 0;
        }
        window.onset >= ONSET_FRAMES
    }

    pub fn expired(&self, now: Instant) -> bool {
        self.window.as_ref().is_some_and(|w| now >= w.deadline)
    }

    pub fn begin(&mut self) {
        self.window = None;
        self.starting = true;
    }

    pub fn take_start(&mut self) -> bool {
        if std::mem::take(&mut self.starting) {
            self.used = self.used.saturating_add(1);
            true
        } else {
            self.used = 0;
            false
        }
    }

    pub fn pause(&mut self) {
        self.window = None;
    }

    pub fn close(&mut self) {
        self.window = None;
        self.starting = false;
        self.origin = None;
        self.used = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config {
            enabled: true,
            window: Duration::from_secs(6),
            holdoff: ECHO_HOLDOFF,
            chain: 3,
        }
    }

    fn spoken() -> (FollowUp, Instant) {
        let now = Instant::now();
        let mut state = FollowUp::default();
        state.note_turn(true, now);
        (state, now)
    }

    #[test]
    fn a_spoken_turn_opens_a_window_after_the_reply() {
        let (mut state, now) = spoken();
        assert!(!state.is_open());
        assert!(state.open(now, &config(), false, false));
        assert!(state.is_open());
    }

    #[test]
    fn a_typed_turn_never_opens_a_window() {
        let now = Instant::now();
        let mut state = FollowUp::default();
        state.note_turn(false, now);
        assert!(!state.open(now, &config(), false, false));
        let mut state = FollowUp::default();
        assert!(!state.open(now, &config(), false, false));
    }

    #[test]
    fn typing_after_a_voice_turn_withdraws_the_window() {
        let (mut state, now) = spoken();
        state.note_turn(false, now);
        assert!(!state.open(now, &config(), false, false));
    }

    #[test]
    fn the_window_ignores_the_echo_of_the_reply() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false, false);
        assert!(!state.listening(now));
        for _ in 0..40 {
            assert!(!state.hear(now + Duration::from_millis(300), true));
        }
        assert!(!state.listening(now + Duration::from_millis(599)));
        assert!(state.listening(now + ECHO_HOLDOFF));
    }

    #[test]
    fn sustained_speech_after_the_holdoff_starts_a_turn() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false, false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        for _ in 0..ONSET_FRAMES - 1 {
            assert!(!state.hear(later, true));
        }
        assert!(state.hear(later, true));
    }

    #[test]
    fn a_short_noise_does_not_start_a_turn() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false, false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        for _ in 0..50 {
            assert!(!state.hear(later, true));
            state.hear(later, false);
        }
    }

    #[test]
    fn the_window_closes_silently_after_the_configured_time() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false, false);
        assert!(!state.expired(now + Duration::from_secs(6)));
        assert!(state.expired(now + ECHO_HOLDOFF + Duration::from_secs(6)));
        state.close();
        assert!(!state.is_open());
        assert!(!state.open(now, &config(), false, false));
    }

    #[test]
    fn a_question_extends_the_window() {
        let (mut state, now) = spoken();
        state.open(now, &config(), true, false);
        let plain_end = now + ECHO_HOLDOFF + Duration::from_secs(6);
        assert!(!state.expired(plain_end));
        assert!(state.expired(plain_end + QUESTION_EXTRA));
    }

    #[test]
    fn follow_ups_chain_up_to_the_limit() {
        let (mut state, now) = spoken();
        for round in 0..3 {
            assert!(state.open(now, &config(), false, false), "round {round}");
            state.begin();
            assert!(state.take_start());
            state.note_turn(true, now);
        }
        assert!(!state.open(now, &config(), false, false));
    }

    #[test]
    fn a_fresh_wake_turn_resets_the_chain() {
        let (mut state, now) = spoken();
        for _ in 0..3 {
            state.open(now, &config(), false, false);
            state.begin();
            state.take_start();
            state.note_turn(true, now);
        }
        assert!(!state.take_start());
        state.note_turn(true, now);
        assert!(state.open(now, &config(), false, false));
    }

    #[test]
    fn cancelling_closes_the_window_and_forgets_the_turn() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false, false);
        state.close();
        assert!(!state.is_open());
        assert!(!state.open(now, &config(), false, false));
    }

    #[test]
    fn quiet_hours_and_the_switch_keep_it_closed() {
        let (mut state, now) = spoken();
        assert!(!state.open(now, &config(), false, true));
        let off = Config {
            enabled: false,
            ..config()
        };
        assert!(!state.open(now, &off, false, false));
    }

    #[test]
    fn an_old_turn_no_longer_counts() {
        let (mut state, now) = spoken();
        assert!(!state.open(
            now + ORIGIN_TTL + Duration::from_secs(1),
            &config(),
            false,
            false
        ));
    }

    #[test]
    fn questions_are_spotted_at_the_end_of_a_reply() {
        assert!(ends_with_question("Do you want me to open it?"));
        assert!(ends_with_question("¿Quieres que lo abra? "));
        assert!(ends_with_question("Shall I? \""));
        assert!(!ends_with_question("It is done."));
        assert!(!ends_with_question("Which one? Never mind."));
        assert!(!ends_with_question(""));
    }
}
