use std::time::Duration;

use chrono::{DateTime, Duration as Span, LocalResult, NaiveDate, TimeZone, Timelike};
use serde::{Deserialize, Serialize};

pub const GRACE_MINUTES: i64 = 90;
pub const MAX_WAIT: Duration = Duration::from_secs(300);
pub const MAX_SNOOZE_MINUTES: u32 = 240;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Morning,
    Evening,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Morning => "morning",
            Kind::Evening => "evening",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Slot {
    pub enabled: bool,
    pub time: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Quiet {
    pub enabled: bool,
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BriefingSettings {
    pub morning: Slot,
    pub evening: Slot,
    pub speak: bool,
    pub notify: bool,
    pub weather: bool,
    pub quiet: Quiet,
}

impl Default for Slot {
    fn default() -> Self {
        Self {
            enabled: false,
            time: "08:00".into(),
        }
    }
}

impl Default for Quiet {
    fn default() -> Self {
        Self {
            enabled: true,
            start: "22:00".into(),
            end: "07:00".into(),
        }
    }
}

impl Default for BriefingSettings {
    fn default() -> Self {
        Self {
            morning: Slot::default(),
            evening: Slot {
                enabled: false,
                time: "18:30".into(),
            },
            speak: false,
            notify: true,
            weather: true,
            quiet: Quiet::default(),
        }
    }
}

pub fn parse_hm(text: &str) -> Option<u16> {
    let (hours, minutes) = text.trim().split_once(':')?;
    if hours.len() != 2 || minutes.len() != 2 {
        return None;
    }
    let hours: u16 = hours.parse().ok()?;
    let minutes: u16 = minutes.parse().ok()?;
    (hours < 24 && minutes < 60).then_some(hours * 60 + minutes)
}

fn fix_time(value: &mut String, fallback: &str) {
    match parse_hm(value) {
        Some(minute) => *value = format!("{:02}:{:02}", minute / 60, minute % 60),
        None => *value = fallback.into(),
    }
}

impl BriefingSettings {
    pub fn sanitised(mut self) -> Self {
        let defaults = BriefingSettings::default();
        fix_time(&mut self.morning.time, &defaults.morning.time);
        fix_time(&mut self.evening.time, &defaults.evening.time);
        fix_time(&mut self.quiet.start, &defaults.quiet.start);
        fix_time(&mut self.quiet.end, &defaults.quiet.end);
        self
    }

    fn slot(&self, kind: Kind) -> &Slot {
        match kind {
            Kind::Morning => &self.morning,
            Kind::Evening => &self.evening,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LastFired {
    pub morning: Option<String>,
    pub evening: Option<String>,
}

impl LastFired {
    fn get(&self, kind: Kind) -> Option<&str> {
        match kind {
            Kind::Morning => self.morning.as_deref(),
            Kind::Evening => self.evening.as_deref(),
        }
    }

    pub fn mark(&mut self, kind: Kind, date: NaiveDate) {
        let value = Some(date.format("%Y-%m-%d").to_string());
        match kind {
            Kind::Morning => self.morning = value,
            Kind::Evening => self.evening = value,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snooze {
    pub kind: String,
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fire {
    pub kind: String,
    pub reason: &'static str,
    pub mark: Option<(Kind, NaiveDate)>,
    pub snooze_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Fire(Fire),
    Wait(Duration),
}

pub fn local_instant<Tz: TimeZone>(tz: &Tz, date: NaiveDate, minute: u16) -> DateTime<Tz> {
    let naive = date
        .and_hms_opt(u32::from(minute / 60), u32::from(minute % 60), 0)
        .unwrap_or_default();
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(instant) => instant,
        LocalResult::Ambiguous(earliest, _) => earliest,
        LocalResult::None => {
            for step in 1..=240 {
                let shifted = naive + Span::minutes(step);
                match tz.from_local_datetime(&shifted) {
                    LocalResult::Single(instant) => return instant,
                    LocalResult::Ambiguous(earliest, _) => return earliest,
                    LocalResult::None => {}
                }
            }
            tz.from_utc_datetime(&naive)
        }
    }
}

pub fn in_quiet(start: u16, end: u16, minute: u16) -> bool {
    if start == end {
        false
    } else if start < end {
        minute >= start && minute < end
    } else {
        minute >= start || minute < end
    }
}

pub fn is_quiet_now<Tz: TimeZone>(quiet: &Quiet, now: &DateTime<Tz>) -> bool {
    if !quiet.enabled {
        return false;
    }
    match (parse_hm(&quiet.start), parse_hm(&quiet.end)) {
        (Some(start), Some(end)) => in_quiet(start, end, minute_of_day(now)),
        _ => false,
    }
}

fn minute_of_day<Tz: TimeZone>(at: &DateTime<Tz>) -> u16 {
    (at.hour() * 60 + at.minute()) as u16
}

pub fn defer<Tz: TimeZone>(tz: &Tz, quiet: &Quiet, at: DateTime<Tz>) -> DateTime<Tz> {
    if !quiet.enabled {
        return at;
    }
    let (Some(start), Some(end)) = (parse_hm(&quiet.start), parse_hm(&quiet.end)) else {
        return at;
    };
    let minute = minute_of_day(&at);
    if !in_quiet(start, end, minute) {
        return at;
    }
    let date = at.date_naive();
    let end_date = if start < end || minute < end {
        date
    } else {
        date.succ_opt().unwrap_or(date)
    };
    let resumed = local_instant(tz, end_date, end);
    if resumed > at {
        resumed
    } else {
        at
    }
}

pub fn next_step<Tz: TimeZone>(
    settings: &BriefingSettings,
    fired: &LastFired,
    snoozes: &[Snooze],
    now: DateTime<Tz>,
) -> Step {
    let tz = now.timezone();
    let today = now.date_naive();
    let tomorrow = today.succ_opt().unwrap_or(today);
    let grace = Span::minutes(GRACE_MINUTES);
    let mut best: Option<(DateTime<Tz>, Fire)> = None;
    let mut consider = |when: DateTime<Tz>, fire: Fire| {
        if best.as_ref().is_none_or(|(current, _)| when < *current) {
            best = Some((when, fire));
        }
    };
    for kind in [Kind::Morning, Kind::Evening] {
        let slot = settings.slot(kind);
        let Some(minute) = parse_hm(&slot.time).filter(|_| slot.enabled) else {
            continue;
        };
        for date in [today, tomorrow] {
            if fired.get(kind) == Some(date.format("%Y-%m-%d").to_string().as_str()) {
                continue;
            }
            let scheduled = local_instant(&tz, date, minute);
            let due = defer(&tz, &settings.quiet, scheduled.clone());
            if due.date_naive() != scheduled.date_naive() || now > due.clone() + grace {
                continue;
            }
            consider(
                due,
                Fire {
                    kind: kind.as_str().into(),
                    reason: "scheduled",
                    mark: Some((kind, date)),
                    snooze_at: None,
                },
            );
        }
    }
    for snooze in snoozes {
        let Some(at) = tz.timestamp_millis_opt(snooze.at_ms).single() else {
            continue;
        };
        consider(
            defer(&tz, &settings.quiet, at),
            Fire {
                kind: snooze.kind.clone(),
                reason: "snooze",
                mark: None,
                snooze_at: Some(snooze.at_ms),
            },
        );
    }
    match best {
        Some((when, fire)) if when <= now => Step::Fire(fire),
        Some((when, _)) => Step::Wait((when - now).to_std().unwrap_or(MAX_WAIT).min(MAX_WAIT)),
        None => Step::Wait(MAX_WAIT),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{NaiveDateTime, Utc};
    use chrono_tz::{America::New_York, Europe::Berlin, Tz};

    fn at(tz: Tz, text: &str) -> DateTime<Tz> {
        let naive = NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap();
        tz.from_local_datetime(&naive).earliest().unwrap()
    }

    fn day(text: &str) -> NaiveDate {
        NaiveDate::parse_from_str(text, "%Y-%m-%d").unwrap()
    }

    fn morning(time: &str) -> BriefingSettings {
        BriefingSettings {
            morning: Slot {
                enabled: true,
                time: time.into(),
            },
            quiet: Quiet {
                enabled: false,
                ..Quiet::default()
            },
            ..BriefingSettings::default()
        }
    }

    fn fired_kind(step: &Step) -> &str {
        match step {
            Step::Fire(fire) => &fire.kind,
            Step::Wait(_) => "none",
        }
    }

    #[test]
    fn defaults_are_off_and_quiet_overnight() {
        let settings = BriefingSettings::default();
        assert!(!settings.morning.enabled);
        assert!(!settings.evening.enabled);
        assert!(!settings.speak);
        assert!(settings.notify);
        assert_eq!(settings.morning.time, "08:00");
        assert_eq!(settings.evening.time, "18:30");
        assert!(settings.quiet.enabled);
        assert_eq!(
            (settings.quiet.start.as_str(), settings.quiet.end.as_str()),
            ("22:00", "07:00")
        );
    }

    #[test]
    fn times_parse_strictly_and_bad_ones_fall_back() {
        assert_eq!(parse_hm("07:05"), Some(425));
        assert_eq!(parse_hm("23:59"), Some(1439));
        for bad in ["7:05", "24:00", "12:60", "noon", "", "12-30", "12:3"] {
            assert_eq!(parse_hm(bad), None, "{bad}");
        }
        let mut settings = BriefingSettings::default();
        settings.morning.time = "soon".into();
        settings.quiet.end = "25:00".into();
        settings.evening.time = " 19:45 ".into();
        let clean = settings.sanitised();
        assert_eq!(clean.morning.time, "08:00");
        assert_eq!(clean.quiet.end, "07:00");
        assert_eq!(clean.evening.time, "19:45");
    }

    #[test]
    fn settings_round_trip_through_json() {
        let mut settings = BriefingSettings::default();
        settings.morning.enabled = true;
        settings.speak = true;
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["morning"]["enabled"], true);
        assert_eq!(json["quiet"]["start"], "22:00");
        let back: BriefingSettings = serde_json::from_value(json).unwrap();
        assert_eq!(back, settings);
        let partial: BriefingSettings =
            serde_json::from_value(serde_json::json!({ "speak": true })).unwrap();
        assert!(partial.speak);
        assert_eq!(partial.evening.time, "18:30");
    }

    #[test]
    fn waits_until_the_morning_slot() {
        let now = at(Berlin, "2026-12-21 06:30");
        let step = next_step(&morning("08:00"), &LastFired::default(), &[], now);
        assert_eq!(step, Step::Wait(MAX_WAIT));
        let near = at(Berlin, "2026-12-21 07:58");
        match next_step(&morning("08:00"), &LastFired::default(), &[], near) {
            Step::Wait(wait) => assert_eq!(wait, Duration::from_secs(120)),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn fires_at_the_slot_and_only_once_a_day() {
        let settings = morning("08:00");
        let now = at(Berlin, "2026-12-21 08:00");
        let Step::Fire(fire) = next_step(&settings, &LastFired::default(), &[], now) else {
            panic!("should fire");
        };
        assert_eq!(fire.kind, "morning");
        assert_eq!(fire.reason, "scheduled");
        assert_eq!(fire.mark, Some((Kind::Morning, day("2026-12-21"))));
        let mut fired = LastFired::default();
        fired.mark(Kind::Morning, day("2026-12-21"));
        assert_eq!(fired.morning.as_deref(), Some("2026-12-21"));
        assert!(matches!(
            next_step(&settings, &fired, &[], now),
            Step::Wait(_)
        ));
        let tomorrow = at(Berlin, "2026-12-22 08:00");
        assert_eq!(
            fired_kind(&next_step(&settings, &fired, &[], tomorrow)),
            "morning"
        );
    }

    #[test]
    fn a_missed_slot_is_caught_up_within_the_grace_period_only() {
        let settings = morning("08:00");
        let late = at(Berlin, "2026-12-21 09:20");
        assert_eq!(
            fired_kind(&next_step(&settings, &LastFired::default(), &[], late)),
            "morning"
        );
        let too_late = at(Berlin, "2026-12-21 09:31");
        assert!(matches!(
            next_step(&settings, &LastFired::default(), &[], too_late),
            Step::Wait(_)
        ));
    }

    #[test]
    fn disabled_slots_never_fire() {
        let mut settings = morning("08:00");
        settings.morning.enabled = false;
        let now = at(Berlin, "2026-12-21 08:00");
        assert!(matches!(
            next_step(&settings, &LastFired::default(), &[], now),
            Step::Wait(_)
        ));
    }

    #[test]
    fn morning_and_evening_are_tracked_separately() {
        let mut settings = morning("08:00");
        settings.evening = Slot {
            enabled: true,
            time: "18:30".into(),
        };
        let mut fired = LastFired::default();
        fired.mark(Kind::Morning, day("2026-12-21"));
        let evening = at(Berlin, "2026-12-21 18:30");
        let step = next_step(&settings, &fired, &[], evening);
        assert_eq!(fired_kind(&step), "evening");
    }

    #[test]
    fn quiet_hours_wrap_around_midnight() {
        assert!(in_quiet(22 * 60, 7 * 60, 23 * 60));
        assert!(in_quiet(22 * 60, 7 * 60, 3 * 60));
        assert!(in_quiet(22 * 60, 7 * 60, 22 * 60));
        assert!(!in_quiet(22 * 60, 7 * 60, 7 * 60));
        assert!(!in_quiet(22 * 60, 7 * 60, 12 * 60));
        assert!(in_quiet(13 * 60, 15 * 60, 14 * 60));
        assert!(!in_quiet(13 * 60, 15 * 60, 15 * 60));
        assert!(!in_quiet(8 * 60, 8 * 60, 8 * 60));
    }

    #[test]
    fn quiet_status_respects_the_switch() {
        let quiet = Quiet::default();
        assert!(is_quiet_now(&quiet, &at(Berlin, "2026-12-21 23:10")));
        assert!(is_quiet_now(&quiet, &at(Berlin, "2026-12-21 06:59")));
        assert!(!is_quiet_now(&quiet, &at(Berlin, "2026-12-21 07:00")));
        let off = Quiet {
            enabled: false,
            ..Quiet::default()
        };
        assert!(!is_quiet_now(&off, &at(Berlin, "2026-12-21 23:10")));
    }

    #[test]
    fn a_morning_slot_inside_quiet_hours_waits_for_them_to_end() {
        let mut settings = morning("06:30");
        settings.quiet.enabled = true;
        let early = at(Berlin, "2026-12-21 06:45");
        assert!(matches!(
            next_step(&settings, &LastFired::default(), &[], early),
            Step::Wait(_)
        ));
        let resumed = at(Berlin, "2026-12-21 07:00");
        assert_eq!(
            fired_kind(&next_step(&settings, &LastFired::default(), &[], resumed)),
            "morning"
        );
    }

    #[test]
    fn deferral_counts_its_grace_from_the_end_of_quiet_hours() {
        let mut settings = morning("06:00");
        settings.quiet.enabled = true;
        let later = at(Berlin, "2026-12-21 08:20");
        assert_eq!(
            fired_kind(&next_step(&settings, &LastFired::default(), &[], later)),
            "morning"
        );
        let too_late = at(Berlin, "2026-12-21 08:31");
        assert!(matches!(
            next_step(&settings, &LastFired::default(), &[], too_late),
            Step::Wait(_)
        ));
    }

    #[test]
    fn a_wrap_up_that_would_slip_into_the_next_day_is_dropped() {
        let settings = BriefingSettings {
            evening: Slot {
                enabled: true,
                time: "23:00".into(),
            },
            ..BriefingSettings::default()
        };
        for moment in ["2026-12-21 23:00", "2026-12-22 07:00", "2026-12-22 07:30"] {
            let step = next_step(&settings, &LastFired::default(), &[], at(Berlin, moment));
            assert!(matches!(step, Step::Wait(_)), "{moment}");
        }
    }

    #[test]
    fn defer_moves_into_the_same_or_next_morning() {
        let quiet = Quiet::default();
        let night = at(Berlin, "2026-12-21 23:30");
        assert_eq!(
            defer(&Berlin, &quiet, night),
            at(Berlin, "2026-12-22 07:00")
        );
        let small_hours = at(Berlin, "2026-12-22 03:00");
        assert_eq!(
            defer(&Berlin, &quiet, small_hours),
            at(Berlin, "2026-12-22 07:00")
        );
        let noon = at(Berlin, "2026-12-22 12:00");
        assert_eq!(defer(&Berlin, &quiet, noon), noon);
    }

    #[test]
    fn a_snooze_fires_when_due_and_is_not_marked_as_a_scheduled_run() {
        let settings = BriefingSettings::default();
        let now = at(Berlin, "2026-12-21 10:00");
        let due = now.timestamp_millis() - 1_000;
        let snoozes = [Snooze {
            kind: "morning".into(),
            at_ms: due,
        }];
        let Step::Fire(fire) = next_step(&settings, &LastFired::default(), &snoozes, now) else {
            panic!("should fire");
        };
        assert_eq!(fire.reason, "snooze");
        assert_eq!(fire.kind, "morning");
        assert_eq!(fire.mark, None);
        assert_eq!(fire.snooze_at, Some(due));
        let waiting = [Snooze {
            kind: "morning".into(),
            at_ms: now.timestamp_millis() + 60_000,
        }];
        match next_step(&settings, &LastFired::default(), &waiting, now) {
            Step::Wait(wait) => assert_eq!(wait, Duration::from_secs(60)),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_snooze_that_ends_in_quiet_hours_waits_for_the_morning() {
        let settings = BriefingSettings::default();
        let now = at(Berlin, "2026-12-21 23:40");
        let snoozes = [Snooze {
            kind: "evening".into(),
            at_ms: at(Berlin, "2026-12-21 23:30").timestamp_millis(),
        }];
        assert!(matches!(
            next_step(&settings, &LastFired::default(), &snoozes, now),
            Step::Wait(_)
        ));
        let morning_after = at(Berlin, "2026-12-22 07:00");
        assert_eq!(
            fired_kind(&next_step(
                &settings,
                &LastFired::default(),
                &snoozes,
                morning_after
            )),
            "evening"
        );
    }

    #[test]
    fn the_earliest_candidate_wins() {
        let mut settings = morning("08:00");
        settings.evening = Slot {
            enabled: true,
            time: "08:10".into(),
        };
        let now = at(Berlin, "2026-12-21 08:20");
        let Step::Fire(first) = next_step(&settings, &LastFired::default(), &[], now) else {
            panic!("should fire");
        };
        assert_eq!(first.kind, "morning");
        let mut fired = LastFired::default();
        fired.mark(Kind::Morning, day("2026-12-21"));
        let Step::Fire(second) = next_step(&settings, &fired, &[], now) else {
            panic!("should fire");
        };
        assert_eq!(second.kind, "evening");
    }

    #[test]
    fn spring_forward_runs_a_slot_in_the_missing_hour_at_the_first_valid_minute() {
        let missing = local_instant(&Berlin, day("2027-03-28"), 2 * 60 + 30);
        assert_eq!(missing, at(Berlin, "2027-03-28 03:00"));
        let settings = morning("02:30");
        let before = at(Berlin, "2027-03-28 01:59");
        assert!(matches!(
            next_step(&settings, &LastFired::default(), &[], before),
            Step::Wait(_)
        ));
        let after = at(Berlin, "2027-03-28 03:00");
        assert_eq!(
            fired_kind(&next_step(&settings, &LastFired::default(), &[], after)),
            "morning"
        );
    }

    #[test]
    fn spring_forward_in_new_york_uses_its_own_gap() {
        let missing = local_instant(&New_York, day("2027-03-14"), 2 * 60 + 15);
        assert_eq!(missing, at(New_York, "2027-03-14 03:00"));
    }

    #[test]
    fn fall_back_picks_the_first_of_two_repeated_hours() {
        let first = local_instant(&Berlin, day("2026-10-25"), 2 * 60 + 30);
        assert_eq!(
            first.with_timezone(&Utc).to_rfc3339(),
            "2026-10-25T00:30:00+00:00"
        );
        let settings = morning("02:30");
        let mut fired = LastFired::default();
        let Step::Fire(fire) = next_step(&settings, &fired, &[], first) else {
            panic!("should fire");
        };
        let (kind, date) = fire.mark.unwrap();
        fired.mark(kind, date);
        let second_pass = first + Span::hours(1);
        assert_eq!(second_pass.format("%H:%M").to_string(), "02:30");
        assert!(matches!(
            next_step(&settings, &fired, &[], second_pass),
            Step::Wait(_)
        ));
    }

    #[test]
    fn the_wait_is_capped_even_across_a_long_dst_day() {
        let settings = morning("08:00");
        let now = at(Berlin, "2026-10-24 22:00");
        assert_eq!(
            next_step(&settings, &LastFired::default(), &[], now),
            Step::Wait(MAX_WAIT)
        );
    }

    #[test]
    fn eight_oclock_means_local_eight_oclock_on_both_sides_of_a_dst_change() {
        let before = local_instant(&Berlin, day("2027-03-27"), 8 * 60);
        let after = local_instant(&Berlin, day("2027-03-29"), 8 * 60);
        assert_eq!(
            before.with_timezone(&Utc).to_rfc3339(),
            "2027-03-27T07:00:00+00:00"
        );
        assert_eq!(
            after.with_timezone(&Utc).to_rfc3339(),
            "2027-03-29T06:00:00+00:00"
        );
        let hours = (after.with_timezone(&Utc) - before.with_timezone(&Utc)).num_hours();
        assert_eq!(hours, 47);
    }

    #[test]
    fn quiet_end_after_a_dst_change_is_still_local_seven() {
        let quiet = Quiet::default();
        let night = at(Berlin, "2027-03-27 23:00");
        let resumed = defer(&Berlin, &quiet, night);
        assert_eq!(
            resumed.format("%Y-%m-%d %H:%M").to_string(),
            "2027-03-28 07:00"
        );
        assert_eq!(resumed.offset().to_string(), "CEST");
    }
}
