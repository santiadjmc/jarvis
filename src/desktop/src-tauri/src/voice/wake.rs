const SETTLE_CHUNKS: u32 = 3;
pub const COOLDOWN_CHUNKS: u32 = 19;
const FALL_RATIO: f32 = 0.6;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Grade {
    None,
    Borderline(f32),
    Confident(f32),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Reading {
    pub grade: Grade,
    pub score: Option<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Thresholds {
    pub low: f32,
    pub high: f32,
}

pub const MIN_LOW: f32 = 0.02;

impl Thresholds {
    pub fn calibrated(sensitivity: f32, owner_peak: Option<f32>) -> Thresholds {
        let base = Thresholds::for_sensitivity(sensitivity);
        match owner_peak.filter(|peak| peak.is_finite()) {
            Some(peak) => Thresholds {
                low: (peak * 0.4).clamp(MIN_LOW, base.low),
                high: base.high,
            },
            None => base,
        }
    }

    pub fn for_sensitivity(sensitivity: f32) -> Thresholds {
        let s = if sensitivity.is_finite() {
            sensitivity.clamp(0.0, 1.0)
        } else {
            0.5
        };
        Thresholds {
            low: 0.30 - 0.24 * s,
            high: 0.70 - 0.30 * s,
        }
    }
}

#[derive(Debug)]
pub struct Trigger {
    thresholds: Thresholds,
    peak: f32,
    age: u32,
    tracking: bool,
    cooldown: u32,
}

impl Trigger {
    pub fn new(thresholds: Thresholds) -> Trigger {
        Trigger {
            thresholds,
            peak: 0.0,
            age: 0,
            tracking: false,
            cooldown: 0,
        }
    }

    pub fn thresholds(&self) -> Thresholds {
        self.thresholds
    }

    pub fn push(&mut self, score: f32) -> Grade {
        if self.cooldown > 0 {
            self.cooldown -= 1;
            return Grade::None;
        }
        if !self.tracking {
            if score < self.thresholds.low {
                return Grade::None;
            }
            self.tracking = true;
            self.peak = score;
            self.age = 0;
        } else {
            self.age += 1;
            self.peak = self.peak.max(score);
        }
        if self.peak >= self.thresholds.high {
            return self.finish(Grade::Confident(self.peak));
        }
        if self.age >= SETTLE_CHUNKS || score < self.peak * FALL_RATIO {
            return self.finish(Grade::Borderline(self.peak));
        }
        Grade::None
    }

    pub fn reset(&mut self) {
        self.tracking = false;
        self.peak = 0.0;
        self.age = 0;
        self.cooldown = 0;
    }

    fn finish(&mut self, grade: Grade) -> Grade {
        self.tracking = false;
        self.peak = 0.0;
        self.age = 0;
        self.cooldown = COOLDOWN_CHUNKS;
        grade
    }
}

const LEADS: [&str; 7] = ["ch", "sh", "j", "y", "h", "g", "ll"];

fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut row = vec![i + 1];
        for (j, cb) in b.iter().enumerate() {
            let cost = usize::from(ca != *cb);
            row.push(
                (previous[j + 1] + 1)
                    .min(row[j] + 1)
                    .min(previous[j] + cost),
            );
        }
        previous = row;
    }
    previous[b.len()]
}

fn sounds_like_jarvis(word: &str) -> bool {
    if word.starts_with("jarvis") || word == "jarvi" {
        return true;
    }
    for lead in LEADS {
        if let Some(rest) = word.strip_prefix(lead) {
            if rest.chars().count() >= 4 && distance(rest, "arvis") <= 1 {
                return true;
            }
        }
    }
    distance(word, "jarvis") <= 1
}

pub fn heard_wake_word(transcript: &str) -> bool {
    let cleaned: String = transcript
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphabetic() { c } else { ' ' })
        .collect();
    let words: Vec<&str> = cleaned.split_whitespace().collect();
    words.iter().any(|w| sounds_like_jarvis(w))
        || words
            .windows(2)
            .any(|pair| sounds_like_jarvis(&format!("{}{}", pair[0], pair[1])))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trigger(sensitivity: f32) -> Trigger {
        Trigger::new(Thresholds::for_sensitivity(sensitivity))
    }

    fn feed(trigger: &mut Trigger, scores: &[f32]) -> Vec<Grade> {
        scores.iter().map(|s| trigger.push(*s)).collect()
    }
    #[test]
    fn silence_never_triggers() {
        let mut t = trigger(0.5);
        assert!(feed(&mut t, &[0.0; 100]).iter().all(|g| *g == Grade::None));
    }

    #[test]
    fn a_high_score_is_confident_at_once() {
        let mut t = trigger(0.5);
        let out = feed(&mut t, &[0.0, 0.02, 0.99]);
        assert_eq!(out[2], Grade::Confident(0.99));
    }

    #[test]
    fn a_middling_score_waits_for_its_peak_then_reports_borderline() {
        let mut t = trigger(0.5);
        let out = feed(&mut t, &[0.0, 0.2, 0.45, 0.5, 0.3]);
        assert_eq!(out[1], Grade::None);
        assert_eq!(out[4], Grade::Borderline(0.5));
    }

    #[test]
    fn a_slow_rise_settles_after_three_chunks() {
        let mut t = trigger(0.5);
        let out = feed(&mut t, &[0.2, 0.21, 0.22, 0.23]);
        assert_eq!(out[3], Grade::Borderline(0.23));
    }

    #[test]
    fn scores_under_the_low_threshold_are_ignored() {
        let mut t = trigger(0.5);
        let low = t.thresholds().low;
        assert_eq!(t.push(low - 0.01), Grade::None);
    }

    #[test]
    fn a_trigger_is_followed_by_a_cooldown() {
        let mut t = trigger(0.5);
        assert!(matches!(t.push(0.99), Grade::Confident(_)));
        for _ in 0..COOLDOWN_CHUNKS {
            assert_eq!(t.push(0.99), Grade::None);
        }
        assert!(matches!(t.push(0.99), Grade::Confident(_)));
    }

    #[test]
    fn more_sensitivity_lowers_both_thresholds() {
        let strict = Thresholds::for_sensitivity(0.0);
        let loose = Thresholds::for_sensitivity(1.0);
        assert!(loose.low < strict.low);
        assert!(loose.high < strict.high);
        assert!(loose.low < loose.high);
    }

    #[test]
    fn a_broken_sensitivity_falls_back_to_the_default() {
        assert_eq!(
            Thresholds::for_sensitivity(f32::NAN),
            Thresholds::for_sensitivity(0.5)
        );
        assert_eq!(
            Thresholds::for_sensitivity(7.0),
            Thresholds::for_sensitivity(1.0)
        );
    }

    #[test]
    fn a_quiet_owner_gets_a_lower_trigger_but_keeps_the_verification_band() {
        let base = Thresholds::for_sensitivity(0.5);
        let quiet = Thresholds::calibrated(0.5, Some(0.1));
        assert!(quiet.low < base.low);
        assert!(quiet.low >= MIN_LOW);
        assert_eq!(quiet.high, base.high);
    }

    #[test]
    fn a_strong_owner_never_loosens_the_default() {
        let base = Thresholds::for_sensitivity(0.5);
        assert_eq!(Thresholds::calibrated(0.5, Some(0.99)), base);
        assert_eq!(Thresholds::calibrated(0.5, None), base);
        assert_eq!(Thresholds::calibrated(0.5, Some(f32::NAN)), base);
    }

    #[test]
    fn a_reset_trigger_starts_clean() {
        let mut t = trigger(0.5);
        assert!(matches!(t.push(0.99), Grade::Confident(_)));
        t.reset();
        assert!(matches!(t.push(0.99), Grade::Confident(_)));
    }

    #[test]
    fn the_transcript_check_accepts_the_name_in_different_accents() {
        for heard in [
            "Hey Jarvis",
            "okay jarvis.",
            "Jarvis, what time is it",
            "hey yarvis",
            "oye Jarvi",
            "ok jar vis",
            "Hey, Charvis!",
            "jarbis",
        ] {
            assert!(heard_wake_word(heard), "{heard}");
        }
    }

    #[test]
    fn the_transcript_check_rejects_similar_words() {
        for heard in [
            "I need service",
            "harvest time",
            "hey travis",
            "so nervous",
            "oye jaime",
            "hey harvey",
            "",
            "   ",
        ] {
            assert!(!heard_wake_word(heard), "{heard}");
        }
    }

    #[test]
    fn edit_distance_counts_single_changes() {
        assert_eq!(distance("jarvis", "jarvis"), 0);
        assert_eq!(distance("yarvis", "jarvis"), 1);
        assert_eq!(distance("", "abc"), 3);
    }
}
