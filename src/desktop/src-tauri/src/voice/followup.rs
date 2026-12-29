use std::time::{Duration, Instant};

use super::settings::FollowUpMode;

pub const ECHO_HOLDOFF: Duration = Duration::from_millis(600);
pub const QUESTION_EXTRA: Duration = Duration::from_secs(4);
pub const ORIGIN_TTL: Duration = Duration::from_secs(180);
pub const ONSET_FRAMES: u32 = 15;
const ONSET_GAP_FRAMES: u32 = 3;
const ONSET_DENSITY_PERCENT: u32 = 70;

const FILLERS: &[&str] = &[
    "um", "umm", "uh", "uhm", "hmm", "hm", "mm", "mhm", "ah", "eh", "er", "oh", "huh", "ugh",
    "the", "a", "i", "y", "e", "o",
];
const ANSWERS: &[&str] = &[
    "yes", "yeah", "yep", "yup", "no", "nope", "sure", "ok", "okay", "sí", "si", "claro", "vale",
    "dale",
];
const HALLUCINATIONS: &[&str] = &[
    "thank you",
    "thanks for watching",
    "thank you for watching",
    "gracias",
    "gracias por ver el video",
    "subtitles by the amaraorg community",
];

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Config {
    pub enabled: bool,
    pub window: Duration,
    pub holdoff: Duration,
    pub chain: u8,
    pub mode: FollowUpMode,
}

#[derive(Debug)]
struct Window {
    listen_from: Instant,
    deadline: Instant,
    loud: u32,
    total: u32,
    gap: u32,
}

#[derive(Debug, Default)]
pub struct FollowUp {
    origin: Option<Instant>,
    used: u8,
    window: Option<Window>,
    starting: bool,
}

pub fn asks_question(text: &str) -> bool {
    let chars: Vec<char> = text.trim().chars().collect();
    let mut ends: Vec<char> = Vec::new();
    for (i, c) in chars.iter().enumerate() {
        if !matches!(c, '.' | '!' | '?' | '…') {
            continue;
        }
        let next = chars[i + 1..]
            .iter()
            .find(|n| !matches!(n, '"' | '\'' | ')' | '”' | '’' | '»' | '*' | '_'));
        if next.is_none_or(|n| n.is_whitespace()) {
            ends.push(*c);
        }
    }
    if let Some(last) = chars.iter().rev().find(|c| !c.is_whitespace()) {
        if !matches!(
            last,
            '.' | '!' | '?' | '…' | '"' | '\'' | ')' | '”' | '’' | '»' | '*' | '_'
        ) {
            ends.push('.');
        }
    }
    ends.iter().rev().take(2).any(|c| *c == '?')
}

pub fn worth_sending(text: &str, answers_question: bool) -> bool {
    let words: Vec<String> = text
        .split_whitespace()
        .map(|word| {
            word.trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
        })
        .filter(|word| !word.is_empty())
        .collect();
    if words.is_empty() || words.iter().all(|word| FILLERS.contains(&word.as_str())) {
        return false;
    }
    let phrase: String = words
        .iter()
        .map(|word| word.replace('.', ""))
        .collect::<Vec<_>>()
        .join(" ");
    if HALLUCINATIONS.contains(&phrase.as_str()) {
        return false;
    }
    words.len() >= 2 || (answers_question && ANSWERS.contains(&words[0].as_str()))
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

    pub fn refusal(&self, now: Instant, config: &Config, question: bool) -> Option<&'static str> {
        if !config.enabled {
            return Some("disabled");
        }
        let fresh = self
            .origin
            .is_some_and(|at| now.duration_since(at) <= ORIGIN_TTL);
        if !fresh {
            return Some("stale");
        }
        if config.mode == FollowUpMode::Question && !question {
            return Some("not wanted");
        }
        if self.used >= config.chain {
            return Some("chain");
        }
        None
    }

    pub fn open(&mut self, now: Instant, config: &Config, question: bool) -> bool {
        self.window = None;
        if self.refusal(now, config, question).is_some() {
            return false;
        }
        let length = config.window
            + if question && config.mode == FollowUpMode::Always {
                QUESTION_EXTRA
            } else {
                Duration::ZERO
            };
        self.window = Some(Window {
            listen_from: now + config.holdoff,
            deadline: now + config.holdoff + length,
            loud: 0,
            total: 0,
            gap: 0,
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
            window.loud = 0;
            window.total = 0;
            window.gap = 0;
            return false;
        }
        if loud {
            window.loud += 1;
            window.total += 1;
            window.gap = 0;
        } else {
            window.gap += 1;
            if window.gap > ONSET_GAP_FRAMES {
                window.loud = 0;
                window.total = 0;
            } else if window.total > 0 {
                window.total += 1;
            }
        }
        window.loud >= ONSET_FRAMES && window.loud * 100 >= window.total * ONSET_DENSITY_PERCENT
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
            mode: FollowUpMode::Always,
        }
    }

    fn asking() -> Config {
        Config {
            mode: FollowUpMode::Question,
            ..config()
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
        assert!(state.open(now, &config(), false));
        assert!(state.is_open());
    }

    #[test]
    fn a_typed_turn_never_opens_a_window() {
        let now = Instant::now();
        let mut state = FollowUp::default();
        state.note_turn(false, now);
        assert!(!state.open(now, &config(), false));
        let mut state = FollowUp::default();
        assert!(!state.open(now, &config(), false));
    }

    #[test]
    fn typing_after_a_voice_turn_withdraws_the_window() {
        let (mut state, now) = spoken();
        state.note_turn(false, now);
        assert!(!state.open(now, &config(), false));
    }

    #[test]
    fn the_window_ignores_the_echo_of_the_reply() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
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
        state.open(now, &config(), false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        for _ in 0..ONSET_FRAMES - 1 {
            assert!(!state.hear(later, true));
        }
        assert!(state.hear(later, true));
    }

    #[test]
    fn a_short_noise_does_not_start_a_turn() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        for _ in 0..50 {
            assert!(!state.hear(later, true));
            state.hear(later, false);
        }
    }

    #[test]
    fn the_window_closes_silently_after_the_configured_time() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
        assert!(!state.expired(now + Duration::from_secs(6)));
        assert!(state.expired(now + ECHO_HOLDOFF + Duration::from_secs(6)));
        state.close();
        assert!(!state.is_open());
        assert!(!state.open(now, &config(), false));
    }

    #[test]
    fn a_statement_does_not_open_the_window_by_default() {
        let (mut state, now) = spoken();
        assert!(!state.open(now, &asking(), false));
        assert!(!state.is_open());
        assert!(state.open(now, &asking(), true));
        assert!(state.is_open());
    }

    #[test]
    fn a_question_window_has_the_plain_length() {
        let (mut state, now) = spoken();
        state.open(now, &asking(), true);
        let end = now + ECHO_HOLDOFF + Duration::from_secs(6);
        assert!(!state.expired(end - Duration::from_millis(1)));
        assert!(state.expired(end));
    }

    #[test]
    fn a_chain_only_continues_when_the_next_reply_asks_again() {
        let (mut state, now) = spoken();
        assert!(state.open(now, &asking(), true));
        state.begin();
        assert!(state.take_start());
        state.note_turn(true, now);
        assert!(!state.open(now, &asking(), false));
        state.note_turn(true, now);
        assert!(state.open(now, &asking(), true));
    }

    #[test]
    fn speech_needs_a_sustained_onset_of_about_three_hundred_ms() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        for _ in 0..14 {
            assert!(!state.hear(later, true));
        }
        assert!(state.hear(later, true));
    }

    #[test]
    fn short_gaps_inside_speech_do_not_restart_the_onset() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        let mut started = false;
        for _ in 0..3 {
            for _ in 0..6 {
                started |= state.hear(later, true);
            }
            state.hear(later, false);
        }
        assert!(started);
    }

    #[test]
    fn a_long_pause_or_a_flutter_never_starts_a_turn() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
        let later = now + ECHO_HOLDOFF + Duration::from_secs(1);
        for _ in 0..40 {
            for _ in 0..14 {
                assert!(!state.hear(later, true));
            }
            for _ in 0..5 {
                state.hear(later, false);
            }
        }
        for _ in 0..200 {
            assert!(!state.hear(later, true));
            assert!(!state.hear(later, false));
        }
    }

    #[test]
    fn empty_filler_and_one_word_transcripts_are_not_sent() {
        for text in [
            "",
            "  ",
            "Um.",
            "uh huh",
            "hmm",
            "Mm-hm",
            "the",
            "Thank you.",
            "Gracias",
            "Pause",
        ] {
            assert!(!worth_sending(text, false), "{text}");
            assert!(!worth_sending(text, true), "{text}");
        }
    }

    #[test]
    fn real_requests_are_sent() {
        for text in [
            "what time is it",
            "Open the calendar",
            "sí, ábrelo",
            "no thanks",
        ] {
            assert!(worth_sending(text, false), "{text}");
        }
    }

    #[test]
    fn a_short_answer_only_counts_after_a_question() {
        for text in ["Yes", "no.", "Sí", "Okay!", "claro"] {
            assert!(worth_sending(text, true), "{text}");
            assert!(!worth_sending(text, false), "{text}");
        }
    }

    #[test]
    fn a_question_extends_the_window_when_always_listening() {
        let (mut state, now) = spoken();
        state.open(now, &config(), true);
        let plain_end = now + ECHO_HOLDOFF + Duration::from_secs(6);
        assert!(!state.expired(plain_end));
        assert!(state.expired(plain_end + QUESTION_EXTRA));
    }

    #[test]
    fn follow_ups_chain_up_to_the_limit() {
        let (mut state, now) = spoken();
        for round in 0..3 {
            assert!(state.open(now, &config(), false), "round {round}");
            state.begin();
            assert!(state.take_start());
            state.note_turn(true, now);
        }
        assert!(!state.open(now, &config(), false));
    }

    #[test]
    fn a_fresh_wake_turn_resets_the_chain() {
        let (mut state, now) = spoken();
        for _ in 0..3 {
            state.open(now, &config(), false);
            state.begin();
            state.take_start();
            state.note_turn(true, now);
        }
        assert!(!state.take_start());
        state.note_turn(true, now);
        assert!(state.open(now, &config(), false));
    }

    #[test]
    fn cancelling_closes_the_window_and_forgets_the_turn() {
        let (mut state, now) = spoken();
        state.open(now, &config(), false);
        state.close();
        assert!(!state.is_open());
        assert!(!state.open(now, &config(), false));
    }

    #[test]
    fn the_switch_keeps_it_closed() {
        let (mut state, now) = spoken();
        let off = Config {
            enabled: false,
            ..config()
        };
        assert!(!state.open(now, &off, false));
    }

    #[test]
    fn refusals_name_their_reason() {
        let (state, now) = spoken();
        let off = Config {
            enabled: false,
            ..config()
        };
        assert_eq!(state.refusal(now, &off, false), Some("disabled"));
        assert_eq!(state.refusal(now, &asking(), false), Some("not wanted"));
        assert_eq!(state.refusal(now, &asking(), true), None);
        let later = now + ORIGIN_TTL + Duration::from_secs(1);
        assert_eq!(state.refusal(later, &config(), false), Some("stale"));
        assert_eq!(
            FollowUp::default().refusal(now, &config(), false),
            Some("stale")
        );
    }

    #[test]
    fn an_old_turn_no_longer_counts() {
        let (mut state, now) = spoken();
        assert!(!state.open(now + ORIGIN_TTL + Duration::from_secs(1), &config(), false));
    }

    #[test]
    fn a_question_near_the_end_counts() {
        assert!(asks_question(
            "Con gusto, señor. ¿A qué hora quiere la alarma y en qué día? Con eso la programo como recordatorio."
        ));
        assert!(asks_question("Done. Shall I open it?"));
        assert!(asks_question("¿Cuál? "));
        assert!(asks_question("Shall I? \""));
        assert!(!asks_question("Which one? Fine. Done. It is open."));
        assert!(!asks_question("It is done."));
        assert!(!asks_question(""));
    }
}
