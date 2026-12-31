use std::sync::mpsc;
use std::time::Duration;

use futures_util::StreamExt;
use zbus::message::Type;
use zbus::zvariant::{ObjectPath, OwnedValue, Value};
use zbus::{MatchRule, MessageStream};

const SETUP_TIMEOUT: Duration = Duration::from_secs(10);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(90);

pub fn screenshot() -> Result<Vec<u8>, String> {
    let (tx, rx) = mpsc::channel::<Result<String, String>>();
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = tx.send(Err(error.to_string()));
                return;
            }
        };
        let _ = tx.send(runtime.block_on(request()));
    });
    let uri = rx
        .recv_timeout(ANSWER_TIMEOUT + SETUP_TIMEOUT)
        .map_err(|_| "the screenshot portal did not answer".to_string())??;
    read_uri(&uri)
}

fn read_uri(uri: &str) -> Result<Vec<u8>, String> {
    let path = url::Url::parse(uri)
        .ok()
        .filter(|u| u.scheme() == "file")
        .and_then(|u| u.to_file_path().ok())
        .ok_or_else(|| "the portal returned an address that is not a file".to_string())?;
    let bytes = std::fs::read(&path).map_err(|e| format!("could not read the portal file: {e}"))?;
    let _ = std::fs::remove_file(&path);
    Ok(bytes)
}

pub fn request_path(unique_name: &str, token: &str) -> String {
    format!(
        "/org/freedesktop/portal/desktop/request/{}/{token}",
        unique_name.trim_start_matches(':').replace('.', "_")
    )
}

async fn request() -> Result<String, String> {
    let connection = zbus::Connection::session()
        .await
        .map_err(|e| format!("the desktop session bus is not reachable: {e}"))?;
    let unique = connection
        .unique_name()
        .map(|n| n.to_string())
        .ok_or("the desktop session bus gave no name")?;
    let token = format!("jarvis{}", fastrand::u32(..));
    let path = request_path(&unique, &token);
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .interface("org.freedesktop.portal.Request")
        .and_then(|b| b.member("Response"))
        .and_then(|b| b.path(path.as_str()))
        .map(|b| b.build())
        .map_err(|e| e.to_string())?;
    let mut stream = MessageStream::for_match_rule(rule, &connection, None)
        .await
        .map_err(|e| e.to_string())?;
    let mut options: std::collections::HashMap<&str, Value<'_>> = std::collections::HashMap::new();
    options.insert("handle_token", Value::from(token.as_str()));
    options.insert("interactive", Value::from(false));
    options.insert("modal", Value::from(false));
    let body = ("", options);
    let call = connection.call_method(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        Some("org.freedesktop.portal.Screenshot"),
        "Screenshot",
        &body,
    );
    let reply = tokio::time::timeout(SETUP_TIMEOUT, call)
        .await
        .map_err(|_| "the screenshot portal did not answer".to_string())?
        .map_err(|e| format!("the screenshot portal refused: {e}"))?;
    let reply_body = reply.body();
    let handle: ObjectPath<'_> = reply_body.deserialize().map_err(|e| e.to_string())?;
    if handle.as_str() != path {
        return Err("the portal used an unexpected request path".to_string());
    }
    let message = tokio::time::timeout(ANSWER_TIMEOUT, stream.next())
        .await
        .map_err(|_| "the screenshot portal waited for an answer that never came".to_string())?
        .ok_or("the portal closed without an answer")?
        .map_err(|e| e.to_string())?;
    let (code, results): (u32, std::collections::HashMap<String, OwnedValue>) =
        message.body().deserialize().map_err(|e| e.to_string())?;
    match code {
        0 => results
            .get("uri")
            .and_then(|v| v.downcast_ref::<&str>().ok())
            .map(str::to_string)
            .ok_or_else(|| "the portal gave no file".to_string()),
        1 => Err("the screenshot was declined in the permission dialog".to_string()),
        _ => Err("the screenshot portal could not take the picture".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_path_follows_the_portal_naming_rules() {
        assert_eq!(
            request_path(":1.234", "jarvis42"),
            "/org/freedesktop/portal/desktop/request/1_234/jarvis42"
        );
    }

    #[test]
    fn only_file_addresses_are_read_and_the_file_is_removed() {
        let path = std::env::temp_dir().join(format!("jarvis-portal-{}.png", std::process::id()));
        std::fs::write(&path, [1u8, 2, 3]).unwrap();
        let uri = url::Url::from_file_path(&path).unwrap().to_string();
        assert_eq!(read_uri(&uri).unwrap(), vec![1, 2, 3]);
        assert!(!path.exists());
        assert!(read_uri("https://example.com/x.png").is_err());
        assert!(read_uri("nonsense").is_err());
    }
}
