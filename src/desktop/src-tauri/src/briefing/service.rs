use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tauri_plugin_store::StoreExt;
use tokio::sync::Notify;

use super::schedule::{
    is_quiet_now, next_step, BriefingSettings, Fire, LastFired, Snooze, Step, MAX_SNOOZE_MINUTES,
};
use crate::shell;

pub const DUE: &str = "jarvis://briefing-due";
pub const CARD: &str = "jarvis://briefing-card";
pub const SETTINGS_CHANGED: &str = "jarvis://briefing-settings";
const FILE: &str = "desktop.json";
const SETTINGS: &str = "briefings";
const FIRED: &str = "briefingFired";
const KINDS: [&str; 3] = ["morning", "evening", "manual"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Due {
    pub kind: String,
    pub reason: String,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CardError {
    #[error("the briefing needs an id")]
    NoId,
    #[error("the briefing kind is not one Jarvis knows")]
    BadKind,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    pub id: String,
    pub kind: String,
    pub body: Value,
}

impl Card {
    pub fn from_value(body: Value) -> Result<Self, CardError> {
        let id = body
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 100)
            .ok_or(CardError::NoId)?
            .to_string();
        let kind = body
            .get("kind")
            .and_then(Value::as_str)
            .filter(|kind| KINDS.contains(kind))
            .ok_or(CardError::BadKind)?
            .to_string();
        Ok(Self { id, kind, body })
    }
}

pub struct State {
    pub settings: BriefingSettings,
    pub fired: LastFired,
    pub snoozes: Vec<Snooze>,
    pub card: Option<Card>,
}

impl State {
    pub fn new(settings: BriefingSettings, fired: LastFired) -> Self {
        Self {
            settings,
            fired,
            snoozes: Vec::new(),
            card: None,
        }
    }

    pub fn snooze_card(&mut self, id: &str, minutes: u32, now_ms: i64) -> Option<i64> {
        let card = self.card.take_if(|card| card.id == id)?;
        let minutes = minutes.clamp(1, MAX_SNOOZE_MINUTES);
        let at_ms = now_ms + i64::from(minutes) * 60_000;
        self.snoozes.push(Snooze {
            kind: card.kind,
            at_ms,
        });
        Some(at_ms)
    }

    pub fn dismiss_card(&mut self, id: &str) -> bool {
        self.card.take_if(|card| card.id == id).is_some()
    }

    pub fn apply_fire(&mut self, fire: &Fire) {
        if let Some((kind, date)) = fire.mark {
            self.fired.mark(kind, date);
        }
        if let Some(at_ms) = fire.snooze_at {
            self.snoozes.retain(|snooze| snooze.at_ms != at_ms);
        }
    }
}

struct Inner {
    app: AppHandle,
    state: Mutex<State>,
    wake: Notify,
    ready: AtomicBool,
    pending: Mutex<Vec<Due>>,
}

#[derive(Clone)]
pub struct BriefingService {
    inner: Arc<Inner>,
}

pub fn load_settings(app: &AppHandle) -> BriefingSettings {
    app.store(FILE)
        .ok()
        .and_then(|store| store.get(SETTINGS))
        .and_then(|raw| serde_json::from_value::<BriefingSettings>(raw).ok())
        .unwrap_or_default()
        .sanitised()
}

fn load_fired(app: &AppHandle) -> LastFired {
    app.store(FILE)
        .ok()
        .and_then(|store| store.get(FIRED))
        .and_then(|raw| serde_json::from_value(raw).ok())
        .unwrap_or_default()
}

fn save_value(app: &AppHandle, key: &str, value: Value) {
    if let Ok(store) = app.store(FILE) {
        store.set(key, value);
        let _ = store.save();
    }
}

impl BriefingService {
    pub fn start(app: &AppHandle) -> Self {
        let state = State::new(load_settings(app), load_fired(app));
        let service = Self {
            inner: Arc::new(Inner {
                app: app.clone(),
                state: Mutex::new(state),
                wake: Notify::new(),
                ready: AtomicBool::new(false),
                pending: Mutex::new(Vec::new()),
            }),
        };
        let runner = service.clone();
        tauri::async_runtime::spawn(async move { runner.run().await });
        service
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    async fn run(&self) {
        loop {
            let step = {
                let state = self.state();
                next_step(
                    &state.settings,
                    &state.fired,
                    &state.snoozes,
                    chrono::Local::now(),
                )
            };
            match step {
                Step::Fire(fire) => self.fire(fire),
                Step::Wait(wait) => {
                    tokio::select! {
                        _ = tokio::time::sleep(wait) => {}
                        _ = self.inner.wake.notified() => {}
                    }
                }
            }
        }
    }

    fn fire(&self, fire: Fire) {
        let fired = {
            let mut state = self.state();
            state.apply_fire(&fire);
            serde_json::to_value(&state.fired).unwrap_or_default()
        };
        save_value(&self.inner.app, FIRED, fired);
        self.deliver(Due {
            kind: fire.kind,
            reason: fire.reason.into(),
        });
    }

    pub fn deliver(&self, due: Due) {
        log::info!("briefing due: {} ({})", due.kind, due.reason);
        if self.inner.ready.load(Ordering::SeqCst) {
            let _ = self.inner.app.emit_to(shell::MAIN, DUE, &due);
        } else {
            self.inner
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(due);
        }
    }

    pub fn ready(&self) -> Vec<Due> {
        let mut pending = self.inner.pending.lock().unwrap_or_else(|e| e.into_inner());
        self.inner.ready.store(true, Ordering::SeqCst);
        std::mem::take(&mut *pending)
    }

    pub fn settings(&self) -> BriefingSettings {
        self.state().settings.clone()
    }

    pub fn set_settings(&self, settings: BriefingSettings) -> BriefingSettings {
        let settings = settings.sanitised();
        self.state().settings = settings.clone();
        save_value(&self.inner.app, SETTINGS, json!(settings));
        let _ = self.inner.app.emit(SETTINGS_CHANGED, &settings);
        self.inner.wake.notify_one();
        settings
    }

    pub fn quiet_now(&self) -> bool {
        is_quiet_now(&self.state().settings.quiet, &chrono::Local::now())
    }

    pub fn brief_now(&self) {
        self.deliver(Due {
            kind: "manual".into(),
            reason: "manual".into(),
        });
    }

    pub fn publish(&self, body: Value) -> Result<(), CardError> {
        let card = Card::from_value(body.clone())?;
        self.state().card = Some(card);
        let _ = self.inner.app.emit(CARD, &body);
        Ok(())
    }

    pub fn current(&self) -> Option<Value> {
        self.state().card.as_ref().map(|card| card.body.clone())
    }

    pub fn dismiss(&self, id: &str) {
        if self.state().dismiss_card(id) {
            let _ = self.inner.app.emit(CARD, Value::Null);
        }
    }

    pub fn snooze(&self, id: &str, minutes: u32) -> Option<i64> {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let at = self.state().snooze_card(id, minutes, now_ms)?;
        let _ = self.inner.app.emit(CARD, Value::Null);
        self.inner.wake.notify_one();
        Some(at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::briefing::schedule::Kind;
    use chrono::NaiveDate;

    fn card(id: &str, kind: &str) -> Card {
        Card::from_value(json!({ "id": id, "kind": kind, "title": "Good morning" })).unwrap()
    }

    #[test]
    fn a_card_needs_an_id_and_a_known_kind() {
        assert_eq!(
            Card::from_value(json!({ "kind": "morning" })).unwrap_err(),
            CardError::NoId
        );
        assert_eq!(
            Card::from_value(json!({ "id": "", "kind": "morning" })).unwrap_err(),
            CardError::NoId
        );
        assert_eq!(
            Card::from_value(json!({ "id": "a", "kind": "weekly" })).unwrap_err(),
            CardError::BadKind
        );
        assert_eq!(
            Card::from_value(json!("nope")).unwrap_err(),
            CardError::NoId
        );
        assert_eq!(card("a", "manual").kind, "manual");
    }

    #[test]
    fn dismissing_clears_only_the_matching_card() {
        let mut state = State::new(BriefingSettings::default(), LastFired::default());
        state.card = Some(card("a", "morning"));
        assert!(!state.dismiss_card("b"));
        assert!(state.card.is_some());
        assert!(state.dismiss_card("a"));
        assert!(state.card.is_none());
        assert!(!state.dismiss_card("a"));
    }

    #[test]
    fn snoozing_schedules_the_same_kind_and_clears_the_card() {
        let mut state = State::new(BriefingSettings::default(), LastFired::default());
        state.card = Some(card("a", "evening"));
        assert_eq!(state.snooze_card("zzz", 15, 1_000), None);
        assert!(state.card.is_some());
        assert_eq!(state.snooze_card("a", 15, 1_000), Some(1_000 + 15 * 60_000));
        assert!(state.card.is_none());
        assert_eq!(
            state.snoozes,
            [Snooze {
                kind: "evening".into(),
                at_ms: 1_000 + 15 * 60_000
            }]
        );
    }

    #[test]
    fn snooze_lengths_are_kept_sensible() {
        let mut state = State::new(BriefingSettings::default(), LastFired::default());
        state.card = Some(card("a", "morning"));
        assert_eq!(state.snooze_card("a", 0, 0), Some(60_000));
        state.card = Some(card("b", "morning"));
        assert_eq!(state.snooze_card("b", 99_999, 0), Some(240 * 60_000));
    }

    #[test]
    fn firing_marks_the_day_and_consumes_the_snooze() {
        let mut state = State::new(BriefingSettings::default(), LastFired::default());
        state.snoozes.push(Snooze {
            kind: "morning".into(),
            at_ms: 5,
        });
        state.snoozes.push(Snooze {
            kind: "evening".into(),
            at_ms: 9,
        });
        let date = NaiveDate::from_ymd_opt(2026, 12, 21).unwrap();
        state.apply_fire(&Fire {
            kind: "morning".into(),
            reason: "scheduled",
            mark: Some((Kind::Morning, date)),
            snooze_at: None,
        });
        assert_eq!(state.fired.morning.as_deref(), Some("2026-12-21"));
        assert_eq!(state.snoozes.len(), 2);
        state.apply_fire(&Fire {
            kind: "morning".into(),
            reason: "snooze",
            mark: None,
            snooze_at: Some(5),
        });
        assert_eq!(state.snoozes.len(), 1);
        assert_eq!(state.snoozes[0].at_ms, 9);
    }

    #[test]
    fn the_due_event_has_the_shape_the_frontend_reads() {
        let due = Due {
            kind: "morning".into(),
            reason: "scheduled".into(),
        };
        assert_eq!(
            serde_json::to_value(&due).unwrap(),
            json!({ "kind": "morning", "reason": "scheduled" })
        );
    }
}
