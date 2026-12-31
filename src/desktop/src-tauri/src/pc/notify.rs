use std::time::Duration;

use serde_json::json;

use super::env::{Env, Notification};
use super::{number, text, Outcome, Params};

const MAX_TITLE: usize = 200;
const MAX_BODY: usize = 2000;
const MAX_TIMEOUT_SECONDS: f64 = 3600.0;

const MAX_ACTIONS: usize = 4;
const MAX_WAIT_SECONDS: f64 = 120.0;

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    let notification = match build(params) {
        Ok(notification) => notification,
        Err(error) => return Outcome::fail(error),
    };
    if notification.actions.is_empty() {
        return match env.bus.notify(&notification) {
            Ok(id) => Outcome::ok(json!({ "posted": true, "id": id })),
            Err(error) => Outcome::fail(format!("Could not post the notification: {error}")),
        };
    }
    let wait = number(params, "waitSeconds").unwrap_or(0.0);
    if !(0.0..=MAX_WAIT_SECONDS).contains(&wait) {
        return Outcome::fail(format!(
            "waitSeconds must be between 0 and {MAX_WAIT_SECONDS}"
        ));
    }
    let token = format!("n{}", crate::control::kill::now_ms());
    match env
        .bus
        .notify_actions(&notification, Duration::from_secs_f64(wait), &token)
    {
        Ok(posted) => Outcome::ok(json!({
            "posted": true,
            "id": posted.id,
            "ref": token,
            "waited": wait > 0.0,
            "action": posted.action,
            "closed": posted.closed_reason.is_some() && posted.action.is_none(),
        })),
        Err(error) => Outcome::fail(format!("Could not post the notification: {error}")),
    }
}

fn parse_actions(params: &Params) -> Result<Vec<(String, String)>, String> {
    let Some(value) = params.get("actions") else {
        return Ok(Vec::new());
    };
    let Some(items) = value.as_array() else {
        return Err("actions must be a list of {id, label}".into());
    };
    if items.len() > MAX_ACTIONS {
        return Err(format!("at most {MAX_ACTIONS} actions"));
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for item in items {
        let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
        let label = item
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let valid_id = !id.is_empty()
            && id.len() <= 64
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if !valid_id {
            return Err("each action needs an id of letters, digits, _ or -".into());
        }
        if label.is_empty() || label.chars().count() > 40 {
            return Err("each action needs a label of up to 40 characters".into());
        }
        if out.iter().any(|(existing, _)| existing == id) {
            return Err(format!("duplicate action id '{id}'"));
        }
        out.push((id.to_string(), label.to_string()));
    }
    Ok(out)
}

fn build(params: &Params) -> Result<Notification, String> {
    let summary = text(params, "title").ok_or("title is required")?;
    if summary.chars().count() > MAX_TITLE {
        return Err(format!("title is longer than {MAX_TITLE} characters"));
    }
    let body = text(params, "body").unwrap_or_default();
    if body.chars().count() > MAX_BODY {
        return Err(format!("body is longer than {MAX_BODY} characters"));
    }
    let urgency = match text(params, "urgency").map(|u| u.to_lowercase()).as_deref() {
        None | Some("normal") => 1,
        Some("low") => 0,
        Some("critical") => 2,
        Some(other) => {
            return Err(format!(
                "unknown urgency '{other}', use low, normal or critical"
            ))
        }
    };
    let timeout_ms = match number(params, "timeoutSeconds") {
        None => -1,
        Some(seconds) if (0.0..=MAX_TIMEOUT_SECONDS).contains(&seconds) => {
            (seconds * 1000.0).round() as i32
        }
        Some(_) => {
            return Err(format!(
                "timeoutSeconds must be between 0 and {MAX_TIMEOUT_SECONDS}"
            ))
        }
    };
    Ok(Notification {
        summary,
        body,
        urgency,
        timeout_ms,
        actions: parse_actions(params)?,
    })
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;
    use serde_json::Value;

    fn call(fakes: &Fakes, value: Value) -> Outcome {
        run(&fakes.env(), value.as_object().unwrap())
    }

    #[test]
    fn posts_with_defaults() {
        let fakes = Fakes::default();
        let out = call(&fakes, json!({"title": " Tea ", "body": "ready"}));
        assert_eq!(out.data.unwrap(), json!({"posted": true, "id": 7}));
        let sent = fakes.bus.notifications.lock().unwrap()[0].clone();
        assert_eq!(
            sent,
            Notification {
                summary: "Tea".to_string(),
                body: "ready".to_string(),
                urgency: 1,
                timeout_ms: -1,
                actions: Vec::new()
            }
        );
    }

    #[test]
    fn maps_urgency_and_timeout() {
        let fakes = Fakes::default();
        call(
            &fakes,
            json!({"title": "x", "urgency": "Critical", "timeoutSeconds": 0}),
        );
        call(
            &fakes,
            json!({"title": "x", "urgency": "low", "timeoutSeconds": 2.5}),
        );
        let sent = fakes.bus.notifications.lock().unwrap().clone();
        assert_eq!((sent[0].urgency, sent[0].timeout_ms), (2, 0));
        assert_eq!((sent[1].urgency, sent[1].timeout_ms), (0, 2500));
    }

    #[test]
    fn rejects_bad_input() {
        let fakes = Fakes::default();
        assert!(call(&fakes, json!({"body": "x"}))
            .error
            .unwrap()
            .contains("title is required"));
        assert!(call(&fakes, json!({"title": "x", "urgency": "loud"}))
            .error
            .unwrap()
            .contains("unknown urgency"));
        assert!(call(&fakes, json!({"title": "x", "timeoutSeconds": -1}))
            .error
            .unwrap()
            .contains("timeoutSeconds"));
        assert!(call(&fakes, json!({"title": "x".repeat(201)}))
            .error
            .unwrap()
            .contains("longer"));
        assert!(fakes.bus.notifications.lock().unwrap().is_empty());
    }

    #[test]
    fn bus_failure_is_reported() {
        let mut fakes = Fakes::default();
        fakes.bus.notify = Err("no daemon".to_string());
        let out = call(&fakes, json!({"title": "x"}));
        assert!(out.error.unwrap().contains("no daemon"));
    }

    #[test]
    fn actions_go_through_the_action_path_and_report_the_choice() {
        let mut fakes = Fakes::default();
        fakes.bus.posted = Ok(super::super::env::Posted {
            id: 12,
            action: Some("do".into()),
            closed_reason: None,
        });
        let out = call(
            &fakes,
            json!({"title": "Disk is full", "actions": [{"id": "do", "label": "Clean up"}, {"id": "later", "label": "Not now"}], "waitSeconds": 30}),
        );
        let data = out.data.unwrap();
        assert_eq!(data["action"], "do");
        assert_eq!(data["waited"], true);
        assert!(data["ref"].as_str().unwrap().starts_with('n'));
        let sent = fakes.bus.notifications.lock().unwrap()[0].clone();
        assert_eq!(sent.actions.len(), 2);
    }

    #[test]
    fn bad_actions_are_rejected() {
        let fakes = Fakes::default();
        let bad = |actions: Value| {
            call(&fakes, json!({"title": "x", "actions": actions}))
                .error
                .is_some()
        };
        assert!(bad(json!("do")));
        assert!(bad(json!([{"id": "a b", "label": "x"}])));
        assert!(bad(json!([{"id": "a", "label": ""}])));
        assert!(bad(
            json!([{"id": "a", "label": "x"}, {"id": "a", "label": "y"}])
        ));
        assert!(bad(json!([1, 2, 3, 4, 5]
            .iter()
            .map(|i| json!({"id": format!("a{i}"), "label": "x"}))
            .collect::<Vec<_>>())));
        let wait = call(
            &fakes,
            json!({"title": "x", "actions": [{"id": "a", "label": "A"}], "waitSeconds": 999}),
        );
        assert!(wait.error.unwrap().contains("waitSeconds"));
        assert!(fakes.bus.notifications.lock().unwrap().is_empty());
    }
}
