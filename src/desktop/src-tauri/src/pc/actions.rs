use std::collections::HashMap;
use std::sync::mpsc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{json, Value};
use zbus::message::Type;
use zbus::zvariant::Value as Variant;
use zbus::{MatchRule, MessageStream};

use super::env::{Notification, Posted};

const IDLE_LIFETIME: Duration = Duration::from_secs(600);
const SETUP_TIMEOUT: Duration = Duration::from_secs(10);

type Sink = Box<dyn Fn(Value) + Send + Sync>;

static SINK: OnceLock<Sink> = OnceLock::new();

pub fn set_sink(sink: Sink) {
    let _ = SINK.set(sink);
}

fn emit(event: Value) {
    if let Some(sink) = SINK.get() {
        sink(event);
    }
}

pub fn post(notification: &Notification, wait: Duration, token: &str) -> Result<Posted, String> {
    let (id_tx, id_rx) = mpsc::channel::<Result<u32, String>>();
    let (done_tx, done_rx) = mpsc::channel::<Posted>();
    let notification = notification.clone();
    let token = token.to_string();
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = id_tx.send(Err(error.to_string()));
                return;
            }
        };
        runtime.block_on(listen(notification, token, id_tx, done_tx));
    });
    let id = id_rx
        .recv_timeout(SETUP_TIMEOUT)
        .map_err(|_| "the notification service did not answer".to_string())??;
    if wait.is_zero() {
        return Ok(Posted {
            id,
            ..Posted::default()
        });
    }
    Ok(done_rx.recv_timeout(wait).unwrap_or(Posted {
        id,
        ..Posted::default()
    }))
}

fn lifetime(notification: &Notification) -> Duration {
    if notification.timeout_ms > 0 {
        Duration::from_millis(notification.timeout_ms as u64) + Duration::from_secs(5)
    } else {
        IDLE_LIFETIME
    }
}

async fn listen(
    notification: Notification,
    token: String,
    id_tx: mpsc::Sender<Result<u32, String>>,
    done_tx: mpsc::Sender<Posted>,
) {
    let connection = match zbus::Connection::session().await {
        Ok(connection) => connection,
        Err(error) => {
            let _ = id_tx.send(Err(format!(
                "the desktop session bus is not reachable: {error}"
            )));
            return;
        }
    };
    let rule = match MatchRule::builder()
        .msg_type(Type::Signal)
        .interface("org.freedesktop.Notifications")
        .map(|builder| builder.build())
    {
        Ok(rule) => rule,
        Err(error) => {
            let _ = id_tx.send(Err(error.to_string()));
            return;
        }
    };
    let mut stream = match MessageStream::for_match_rule(rule, &connection, None).await {
        Ok(stream) => stream,
        Err(error) => {
            let _ = id_tx.send(Err(error.to_string()));
            return;
        }
    };
    let id = match send(&connection, &notification).await {
        Ok(id) => id,
        Err(error) => {
            let _ = id_tx.send(Err(error));
            return;
        }
    };
    let _ = id_tx.send(Ok(id));
    let deadline = Instant::now() + lifetime(&notification);
    let kill = crate::control::kill::global();
    loop {
        if kill.is_killed() || Instant::now() >= deadline {
            return;
        }
        let next = tokio::time::timeout(Duration::from_millis(250), stream.next()).await;
        let Ok(Some(Ok(message))) = next else {
            if matches!(next, Ok(None)) {
                return;
            }
            continue;
        };
        let header = message.header();
        let Some(member) = header.member().map(|m| m.as_str().to_string()) else {
            continue;
        };
        let body = message.body();
        let posted = match member.as_str() {
            "ActionInvoked" => match body.deserialize::<(u32, String)>() {
                Ok((target, action)) if target == id => Posted {
                    id,
                    action: Some(action),
                    closed_reason: None,
                },
                _ => continue,
            },
            "NotificationClosed" => match body.deserialize::<(u32, u32)>() {
                Ok((target, reason)) if target == id => Posted {
                    id,
                    action: None,
                    closed_reason: Some(reason),
                },
                _ => continue,
            },
            _ => continue,
        };
        emit(event(&token, &notification, &posted));
        let _ = done_tx.send(posted);
        return;
    }
}

pub fn event(token: &str, notification: &Notification, posted: &Posted) -> Value {
    json!({
        "ref": token,
        "notificationId": posted.id,
        "title": notification.summary.chars().take(80).collect::<String>(),
        "event": if posted.action.is_some() { "invoked" } else { "closed" },
        "action": posted.action,
        "reason": posted.closed_reason,
    })
}

async fn send(connection: &zbus::Connection, notification: &Notification) -> Result<u32, String> {
    let mut hints: HashMap<&str, Variant<'_>> = HashMap::new();
    hints.insert("urgency", Variant::U8(notification.urgency));
    let mut actions: Vec<&str> = Vec::new();
    for (id, label) in &notification.actions {
        actions.push(id);
        actions.push(label);
    }
    let reply = connection
        .call_method(
            Some("org.freedesktop.Notifications"),
            "/org/freedesktop/Notifications",
            Some("org.freedesktop.Notifications"),
            "Notify",
            &(
                "Jarvis",
                0u32,
                "",
                notification.summary.as_str(),
                notification.body.as_str(),
                actions,
                hints,
                notification.timeout_ms,
            ),
        )
        .await
        .map_err(|error| error.to_string())?;
    reply
        .body()
        .deserialize::<u32>()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note() -> Notification {
        Notification {
            summary: "Disk is full".into(),
            body: String::new(),
            urgency: 1,
            timeout_ms: -1,
            actions: vec![("do".into(), "Clean".into())],
        }
    }

    #[test]
    fn an_invoked_action_becomes_an_event() {
        let posted = Posted {
            id: 5,
            action: Some("do".into()),
            closed_reason: None,
        };
        let value = event("n1", &note(), &posted);
        assert_eq!(value["event"], "invoked");
        assert_eq!(value["action"], "do");
        assert_eq!(value["ref"], "n1");
        assert_eq!(value["notificationId"], 5);
    }

    #[test]
    fn a_dismissal_is_reported_as_closed() {
        let posted = Posted {
            id: 5,
            action: None,
            closed_reason: Some(2),
        };
        let value = event("n1", &note(), &posted);
        assert_eq!(value["event"], "closed");
        assert_eq!(value["reason"], 2);
    }

    #[test]
    fn the_listener_outlives_the_popup_a_little() {
        let mut n = note();
        assert_eq!(lifetime(&n), IDLE_LIFETIME);
        n.timeout_ms = 5000;
        assert_eq!(lifetime(&n), Duration::from_secs(10));
    }
}
