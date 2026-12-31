use std::collections::HashMap;
use std::os::fd::AsRawFd;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use zbus::message::Type;
use zbus::zvariant::{DynamicType, ObjectPath, OwnedFd, OwnedValue, Value};
use zbus::{Connection, MatchRule, MessageStream};

use super::cast::{CastError, CastShot};

const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const DIALOG_TIMEOUT: Duration = Duration::from_secs(120);
const GRAB_TIMEOUT: Duration = Duration::from_secs(15);
const DESKTOP: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const CAST: &str = "org.freedesktop.portal.ScreenCast";

type Results = HashMap<String, OwnedValue>;

fn has(program: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|paths| std::env::split_paths(&paths).any(|dir| dir.join(program).is_file()))
}

pub fn support() -> Result<(), String> {
    if !has("gst-launch-1.0") {
        return Err(
            "Repeated screen capture needs GStreamer (gst-launch-1.0) with its PipeWire plugin."
                .into(),
        );
    }
    if has("gst-inspect-1.0") {
        let found = Command::new("gst-inspect-1.0")
            .args(["--exists", "pipewiresrc"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !found {
            return Err("The GStreamer PipeWire plugin is missing (gstreamer1.0-pipewire).".into());
        }
    }
    Ok(())
}

pub fn gst_args(fd: i32, node: u32, out: &str) -> Vec<String> {
    [
        "-q".to_string(),
        "pipewiresrc".to_string(),
        format!("fd={fd}"),
        format!("path={node}"),
        "num-buffers=1".to_string(),
        "!".to_string(),
        "videoconvert".to_string(),
        "!".to_string(),
        "pngenc".to_string(),
        "!".to_string(),
        "filesink".to_string(),
        format!("location={out}"),
    ]
    .to_vec()
}

fn unwrap<'a, 'b>(value: &'b Value<'a>) -> &'b Value<'a> {
    match value {
        Value::Value(inner) => unwrap(inner),
        other => other,
    }
}

pub fn first_node(results: &Results) -> Option<u32> {
    let streams = results.get("streams")?;
    let Value::Array(array) = &**streams else {
        return None;
    };
    let Value::Structure(structure) = unwrap(array.iter().next()?) else {
        return None;
    };
    match unwrap(structure.fields().first()?) {
        Value::U32(node) => Some(*node),
        _ => None,
    }
}

pub fn shot(token: Option<&str>, interactive: bool) -> Result<CastShot, CastError> {
    support().map_err(CastError::Unsupported)?;
    let (tx, rx) = mpsc::channel();
    let token = token.map(str::to_string);
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = tx.send(Err(CastError::Failed(error.to_string())));
                return;
            }
        };
        let _ = tx.send(runtime.block_on(session(token, interactive)));
    });
    let wait = if interactive {
        DIALOG_TIMEOUT + GRAB_TIMEOUT + CALL_TIMEOUT
    } else {
        DIALOG_TIMEOUT + GRAB_TIMEOUT
    };
    rx.recv_timeout(wait).unwrap_or_else(|_| {
        Err(CastError::Failed(
            "the screen sharing portal did not answer".into(),
        ))
    })
}

fn request_path(connection: &Connection, token: &str) -> Result<String, CastError> {
    let unique = connection
        .unique_name()
        .map(|n| n.to_string())
        .ok_or_else(|| CastError::Failed("the session bus gave no name".into()))?;
    Ok(super::portal::request_path(&unique, token))
}

async fn request<B>(
    connection: &Connection,
    method: &str,
    body: &B,
    token: &str,
    limit: Duration,
) -> Result<Results, CastError>
where
    B: serde::Serialize + DynamicType,
{
    let path = request_path(connection, token)?;
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .interface("org.freedesktop.portal.Request")
        .and_then(|b| b.member("Response"))
        .and_then(|b| b.path(path.as_str()))
        .map(|b| b.build())
        .map_err(|e| CastError::Failed(e.to_string()))?;
    let mut stream = MessageStream::for_match_rule(rule, connection, None)
        .await
        .map_err(|e| CastError::Failed(e.to_string()))?;
    let reply = tokio::time::timeout(
        CALL_TIMEOUT,
        connection.call_method(Some(DESKTOP), PATH, Some(CAST), method, body),
    )
    .await
    .map_err(|_| CastError::Failed("the screen sharing portal did not answer".into()))?
    .map_err(|e| CastError::Failed(format!("the screen sharing portal refused {method}: {e}")))?;
    let reply_body = reply.body();
    let handle: ObjectPath<'_> = reply_body
        .deserialize()
        .map_err(|e| CastError::Failed(e.to_string()))?;
    if handle.as_str() != path {
        return Err(CastError::Failed(
            "the portal used an unexpected request path".into(),
        ));
    }
    let message = tokio::time::timeout(limit, stream.next())
        .await
        .map_err(|_| CastError::Failed("the portal waited for an answer that never came".into()))?
        .ok_or_else(|| CastError::Failed("the portal closed without an answer".into()))?
        .map_err(|e| CastError::Failed(e.to_string()))?;
    let (code, results): (u32, Results) = message
        .body()
        .deserialize()
        .map_err(|e| CastError::Failed(e.to_string()))?;
    match code {
        0 => Ok(results),
        1 => Err(CastError::Declined),
        _ => Err(CastError::Revoked),
    }
}

fn fresh(prefix: &str) -> String {
    format!("{prefix}{}", fastrand::u32(..))
}

async fn session(token: Option<String>, interactive: bool) -> Result<CastShot, CastError> {
    let connection = Connection::session()
        .await
        .map_err(|e| CastError::Failed(format!("the desktop session bus is not reachable: {e}")))?;
    let limit = if interactive {
        DIALOG_TIMEOUT
    } else {
        GRAB_TIMEOUT + DIALOG_TIMEOUT
    };

    let create = fresh("jarviscreate");
    let mut options: HashMap<&str, Value<'_>> = HashMap::new();
    options.insert("handle_token", Value::from(create.as_str()));
    let session_token = fresh("jarvissession");
    options.insert("session_handle_token", Value::from(session_token.as_str()));
    let created = request(
        &connection,
        "CreateSession",
        &(options,),
        &create,
        CALL_TIMEOUT,
    )
    .await?;
    let handle = created
        .get("session_handle")
        .and_then(|v| {
            v.downcast_ref::<&str>()
                .ok()
                .map(str::to_string)
                .or_else(|| {
                    v.downcast_ref::<ObjectPath<'_>>()
                        .ok()
                        .map(|p| p.to_string())
                })
        })
        .ok_or_else(|| CastError::Failed("the portal gave no session".into()))?;
    let session_path = ObjectPath::try_from(handle.as_str())
        .map_err(|e| CastError::Failed(e.to_string()))?
        .into_owned();

    let result = run(&connection, &session_path, token.as_deref(), limit).await;
    let _ = connection
        .call_method(
            Some(DESKTOP),
            session_path.as_str(),
            Some("org.freedesktop.portal.Session"),
            "Close",
            &(),
        )
        .await;
    result
}

async fn run(
    connection: &Connection,
    session: &ObjectPath<'_>,
    token: Option<&str>,
    limit: Duration,
) -> Result<CastShot, CastError> {
    let select = fresh("jarvisselect");
    let mut options: HashMap<&str, Value<'_>> = HashMap::new();
    options.insert("handle_token", Value::from(select.as_str()));
    options.insert("types", Value::from(1u32));
    options.insert("multiple", Value::from(false));
    options.insert("cursor_mode", Value::from(1u32));
    options.insert("persist_mode", Value::from(2u32));
    if let Some(token) = token {
        options.insert("restore_token", Value::from(token));
    }
    request(
        connection,
        "SelectSources",
        &(session, options),
        &select,
        CALL_TIMEOUT,
    )
    .await?;

    let start = fresh("jarvisstart");
    let mut options: HashMap<&str, Value<'_>> = HashMap::new();
    options.insert("handle_token", Value::from(start.as_str()));
    let started = request(connection, "Start", &(session, "", options), &start, limit).await?;
    let node = first_node(&started)
        .ok_or_else(|| CastError::Failed("the portal shared no screen".into()))?;
    let next = started
        .get("restore_token")
        .and_then(|v| v.downcast_ref::<&str>().ok())
        .map(str::to_string);

    let empty: HashMap<&str, Value<'_>> = HashMap::new();
    let reply = connection
        .call_method(
            Some(DESKTOP),
            PATH,
            Some(CAST),
            "OpenPipeWireRemote",
            &(session, empty),
        )
        .await
        .map_err(|e| CastError::Failed(format!("could not open the PipeWire stream: {e}")))?;
    let fd: OwnedFd = reply
        .body()
        .deserialize()
        .map_err(|e| CastError::Failed(e.to_string()))?;
    let png = grab(&fd, node)?;
    Ok(CastShot { png, token: next })
}

fn grab(fd: &OwnedFd, node: u32) -> Result<Vec<u8>, CastError> {
    let raw = fd.as_raw_fd();
    let flags = unsafe { libc::fcntl(raw, libc::F_GETFD) };
    if flags < 0 || unsafe { libc::fcntl(raw, libc::F_SETFD, flags & !libc::FD_CLOEXEC) } < 0 {
        return Err(CastError::Failed(
            "could not share the PipeWire stream".into(),
        ));
    }
    let out = std::env::var_os("XDG_RUNTIME_DIR")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir)
        .join(format!(
            "jarvis-cast-{}-{}.png",
            std::process::id(),
            fastrand::u32(..)
        ));
    let mut child = Command::new("gst-launch-1.0")
        .args(gst_args(raw, node, &out.to_string_lossy()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| CastError::Failed(format!("could not start gst-launch-1.0: {e}")))?;
    let deadline = Instant::now() + GRAB_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let bytes = std::fs::read(&out).ok().filter(|b| !b.is_empty());
    let _ = std::fs::remove_file(&out);
    match (status, bytes) {
        (Some(status), Some(bytes)) if status.success() => Ok(bytes),
        (None, _) => Err(CastError::Failed(
            "no frame arrived from the screen stream".into(),
        )),
        _ => Err(CastError::Failed(
            "could not read a frame from the screen stream".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zbus::zvariant::Structure;

    #[test]
    fn the_pipeline_takes_one_frame_from_the_given_fd_and_node() {
        let args = gst_args(7, 42, "/run/x.png");
        assert_eq!(args[1], "pipewiresrc");
        assert!(args.contains(&"fd=7".to_string()));
        assert!(args.contains(&"path=42".to_string()));
        assert!(args.contains(&"num-buffers=1".to_string()));
        assert_eq!(args.last().unwrap(), "location=/run/x.png");
        assert!(args.contains(&"pngenc".to_string()));
    }

    #[test]
    fn the_first_stream_node_is_read_from_the_start_reply() {
        let props: HashMap<&str, Value<'_>> = HashMap::new();
        let stream = Structure::from((47u32, props));
        let array = Value::new(vec![Value::Structure(stream)]);
        let mut results = Results::new();
        results.insert("streams".into(), OwnedValue::try_from(array).unwrap());
        assert_eq!(first_node(&results), Some(47));
        assert_eq!(first_node(&Results::new()), None);
    }
}
