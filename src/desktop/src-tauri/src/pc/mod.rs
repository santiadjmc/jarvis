use serde::Serialize;
use serde_json::{Map, Value};

mod calls;
pub mod commands;

#[cfg(target_os = "linux")]
pub mod actions;
#[cfg(target_os = "linux")]
mod appenv;
#[cfg(target_os = "linux")]
mod clipboard;
#[cfg(target_os = "linux")]
mod env;
#[cfg(target_os = "linux")]
mod exec;
#[cfg(target_os = "linux")]
pub mod files;
#[cfg(target_os = "linux")]
mod journal;
#[cfg(target_os = "linux")]
mod launch;
#[cfg(target_os = "linux")]
mod lock;
#[cfg(target_os = "linux")]
mod media;
#[cfg(target_os = "linux")]
mod notify;
#[cfg(target_os = "linux")]
pub mod paths;
#[cfg(target_os = "linux")]
mod processes;
#[cfg(target_os = "linux")]
mod redact;
#[cfg(target_os = "linux")]
pub mod screen;
#[cfg(target_os = "linux")]
mod services;
#[cfg(target_os = "linux")]
mod sysinfo;
#[cfg(target_os = "linux")]
mod system;
#[cfg(target_os = "linux")]
mod volume;
#[cfg(target_os = "linux")]
mod wm;

pub type Params = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Outcome {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Outcome {
    pub fn ok(data: Value) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn fail(error: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(error.into()),
        }
    }
}

impl From<Result<Value, String>> for Outcome {
    fn from(result: Result<Value, String>) -> Self {
        match result {
            Ok(data) => Self::ok(data),
            Err(error) => Self::fail(error),
        }
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn text(params: &Params, key: &str) -> Option<String> {
    let value = params.get(key)?.as_str()?.trim();
    (!value.is_empty()).then(|| value.to_string())
}

#[cfg(target_os = "linux")]
pub(crate) fn number(params: &Params, key: &str) -> Option<f64> {
    let value = params.get(key)?;
    let parsed = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    parsed.filter(|n| n.is_finite())
}

#[cfg(target_os = "linux")]
pub(crate) fn action(params: &Params, allowed: &[&str]) -> Result<String, String> {
    let Some(action) = text(params, "action") else {
        return Err(format!("action is required: {}", allowed.join(", ")));
    };
    let action = action.to_lowercase().replace(['-', ' '], "_");
    if allowed.contains(&action.as_str()) {
        Ok(action)
    } else {
        Err(format!(
            "unknown action '{action}', use one of: {}",
            allowed.join(", ")
        ))
    }
}

#[cfg(target_os = "linux")]
pub fn capabilities() -> Vec<String> {
    TOOLS
        .iter()
        .map(|(_, capability)| (*capability).to_string())
        .collect()
}

#[cfg(not(target_os = "linux"))]
pub fn capabilities() -> Vec<String> {
    Vec::new()
}

#[cfg(target_os = "linux")]
const TOOLS: [(&str, &str); 13] = [
    ("pc_media", "pc:media"),
    ("pc_volume", "pc:volume"),
    ("pc_lock_screen", "pc:lock_screen"),
    ("pc_windows", "pc:windows"),
    ("pc_screenshot", "pc:screen"),
    ("pc_launch", "pc:launch"),
    ("pc_notify", "pc:notify"),
    ("pc_exec", "pc:exec"),
    ("pc_processes", "pc:processes"),
    ("pc_system_info", "pc:sysinfo"),
    ("pc_services", "pc:services"),
    ("pc_files", "pc:files"),
    ("pc_clipboard", "pc:clipboard"),
];

#[cfg(target_os = "linux")]
pub fn execute(name: &str, params: &Params, risk: Option<&str>) -> Outcome {
    let env = env::Env::system();
    execute_with(&env, name, params, risk)
}

#[cfg(target_os = "linux")]
fn execute_with(env: &env::Env<'_>, name: &str, params: &Params, risk: Option<&str>) -> Outcome {
    match name {
        "pc_media" => media::run(env, params),
        "pc_volume" => volume::run(env, params),
        "pc_lock_screen" => lock::run(env),
        "pc_windows" => wm::run(env, params),
        "pc_screenshot" => screen::run(env, params, risk),
        "pc_launch" => launch::run(env, params),
        "pc_notify" => notify::run(env, params),
        "pc_exec" => exec::run(params, risk),
        "pc_processes" => processes::run(params, risk),
        "pc_system_info" => sysinfo::run(env, params),
        "pc_services" => services::run(env, params, risk),
        "pc_files" => files::run(params, risk),
        "pc_clipboard" => clipboard::run(env, params),
        other => Outcome::fail(format!("{other} is not a computer control tool")),
    }
}

#[cfg(not(target_os = "linux"))]
pub fn execute(name: &str, _params: &Params, _risk: Option<&str>) -> Outcome {
    Outcome::fail(format!(
        "{name} is not supported on this operating system yet, computer control only works on Linux for now"
    ))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use serde_json::json;

    fn params(value: Value) -> Params {
        value.as_object().cloned().unwrap()
    }

    #[test]
    fn text_trims_and_drops_blanks() {
        let p = params(json!({"a": "  hi  ", "b": "   ", "c": 4}));
        assert_eq!(text(&p, "a").as_deref(), Some("hi"));
        assert_eq!(text(&p, "b"), None);
        assert_eq!(text(&p, "c"), None);
        assert_eq!(text(&p, "missing"), None);
    }

    #[test]
    fn number_accepts_numbers_and_numeric_strings() {
        let p = params(json!({"a": 4.5, "b": " 7 ", "c": "x", "d": true}));
        assert_eq!(number(&p, "a"), Some(4.5));
        assert_eq!(number(&p, "b"), Some(7.0));
        assert_eq!(number(&p, "c"), None);
        assert_eq!(number(&p, "d"), None);
    }

    #[test]
    fn action_normalizes_and_validates() {
        let allowed = ["play", "play_pause"];
        assert_eq!(
            action(&params(json!({"action": "Play-Pause"})), &allowed).unwrap(),
            "play_pause"
        );
        assert!(action(&params(json!({})), &allowed)
            .unwrap_err()
            .contains("action is required"));
        assert!(action(&params(json!({"action": "dance"})), &allowed)
            .unwrap_err()
            .contains("unknown action 'dance'"));
    }

    #[test]
    fn every_tool_has_a_capability() {
        let caps = capabilities();
        assert_eq!(caps.len(), 13);
        assert!(caps.iter().all(|c| c.starts_with("pc:")));
    }

    #[test]
    fn unknown_tool_is_refused() {
        let fakes = env::fake::Fakes::default();
        let outcome = execute_with(&fakes.env(), "pc_nope", &Params::new(), None);
        assert!(!outcome.success);
        assert!(outcome.error.unwrap().contains("pc_nope"));
    }

    #[test]
    fn outcome_serializes_without_empty_fields() {
        let ok = serde_json::to_value(Outcome::ok(json!({"a": 1}))).unwrap();
        assert_eq!(ok, json!({"success": true, "data": {"a": 1}}));
        let fail = serde_json::to_value(Outcome::fail("no")).unwrap();
        assert_eq!(fail, json!({"success": false, "error": "no"}));
    }
}
