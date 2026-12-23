use serde_json::json;

use super::env::{Env, Notification};
use super::{number, text, Outcome, Params};

const MAX_TITLE: usize = 200;
const MAX_BODY: usize = 2000;
const MAX_TIMEOUT_SECONDS: f64 = 3600.0;

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    match build(params) {
        Ok(notification) => match env.bus.notify(&notification) {
            Ok(id) => Outcome::ok(json!({ "posted": true, "id": id })),
            Err(error) => Outcome::fail(format!("Could not post the notification: {error}")),
        },
        Err(error) => Outcome::fail(error),
    }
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
                timeout_ms: -1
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
}
