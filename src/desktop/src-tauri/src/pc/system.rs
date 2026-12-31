use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use zbus::blocking::{connection, fdo::DBusProxy, Connection};
use zbus::names::BusName;
use zbus::zvariant::{OwnedValue, Value};

use super::appenv;
use super::env::{Bus, CmdOutput, Notification, PlayerState, Posted, Runner};

const MPRIS_PREFIX: &str = "org.mpris.MediaPlayer2.";
const MPRIS_PATH: &str = "/org/mpris/MediaPlayer2";
const MPRIS_PLAYER: &str = "org.mpris.MediaPlayer2.Player";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const DRAIN_GRACE: Duration = Duration::from_millis(300);
const KWIN_TIMEOUT: Duration = Duration::from_secs(5);

pub struct SystemRunner;

fn path_has(program: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&paths).any(|dir| {
        let candidate: PathBuf = dir.join(program);
        candidate.is_file()
    })
}

struct Drain {
    buffer: Arc<Mutex<Vec<u8>>>,
    handle: std::thread::JoinHandle<()>,
}

fn drain<R: Read + Send + 'static>(stream: Option<R>) -> Drain {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let sink = buffer.clone();
    let handle = std::thread::spawn(move || {
        let Some(mut stream) = stream else {
            return;
        };
        let mut chunk = [0u8; 4096];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => sink
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .extend_from_slice(&chunk[..read]),
            }
        }
    });
    Drain { buffer, handle }
}

impl Drain {
    fn collect(self) -> String {
        let deadline = Instant::now() + DRAIN_GRACE;
        while !self.handle.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let bytes = self
            .buffer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        String::from_utf8_lossy(&bytes).to_string()
    }
}

impl Runner for SystemRunner {
    fn run(&self, program: &str, args: &[&str]) -> Result<CmdOutput, String> {
        let mut command = Command::new(program);
        appenv::apply(&mut command);
        let mut child = command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("could not start {program}: {error}"))?;
        let stdout = drain(child.stdout.take());
        let stderr = drain(child.stderr.take());
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        let status = loop {
            if crate::control::kill::global().is_killed() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{program} was stopped by the kill switch"));
            }
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Ok(None) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{program} did not finish in time"));
                }
                Err(error) => return Err(format!("{program} failed: {error}")),
            }
        };
        Ok(CmdOutput {
            code: status.code().unwrap_or(-1),
            stdout: stdout.collect(),
            stderr: stderr.collect(),
        })
    }

    fn run_input(&self, program: &str, args: &[&str], input: &str) -> Result<CmdOutput, String> {
        let mut command = Command::new(program);
        appenv::apply(&mut command);
        let mut child = command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("could not start {program}: {error}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            let data = input.as_bytes().to_vec();
            std::thread::spawn(move || {
                use std::io::Write;
                let _ = stdin.write_all(&data);
            });
        }
        let stdout = drain(child.stdout.take());
        let stderr = drain(child.stderr.take());
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        let status = loop {
            if crate::control::kill::global().is_killed() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{program} was stopped by the kill switch"));
            }
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Ok(None) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{program} did not finish in time"));
                }
                Err(error) => return Err(format!("{program} failed: {error}")),
            }
        };
        Ok(CmdOutput {
            code: status.code().unwrap_or(-1),
            stdout: stdout.collect(),
            stderr: stderr.collect(),
        })
    }

    fn spawn(&self, program: &str, args: &[&str]) -> Result<(), String> {
        let mut command = Command::new(program);
        appenv::apply(&mut command);
        let mut child = command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("could not start {program}: {error}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }

    fn exists(&self, program: &str) -> bool {
        path_has(program)
    }
}

pub struct SystemBus;

fn session() -> Result<Connection, String> {
    Connection::session()
        .map_err(|error| format!("the desktop session bus is not reachable: {error}"))
}

fn text_of(value: &OwnedValue) -> Option<String> {
    value.downcast_ref::<&str>().ok().map(str::to_string)
}

fn int_of(value: &OwnedValue) -> Option<i64> {
    match &**value {
        Value::I64(n) => Some(*n),
        Value::U64(n) => i64::try_from(*n).ok(),
        Value::I32(n) => Some(i64::from(*n)),
        Value::U32(n) => Some(i64::from(*n)),
        _ => None,
    }
}

fn strings_of(value: &OwnedValue) -> Vec<String> {
    match &**value {
        Value::Array(array) => array
            .iter()
            .filter_map(|item| match item {
                Value::Str(s) => Some(s.to_string()),
                _ => None,
            })
            .collect(),
        Value::Str(s) => vec![s.to_string()],
        _ => Vec::new(),
    }
}

fn get_all(
    connection: &Connection,
    bus_name: &str,
    interface: &str,
) -> Result<HashMap<String, OwnedValue>, String> {
    let reply = connection
        .call_method(
            Some(bus_name),
            MPRIS_PATH,
            Some("org.freedesktop.DBus.Properties"),
            "GetAll",
            &(interface,),
        )
        .map_err(|error| error.to_string())?;
    reply
        .body()
        .deserialize::<HashMap<String, OwnedValue>>()
        .map_err(|error| error.to_string())
}

impl Bus for SystemBus {
    fn mpris_players(&self) -> Result<Vec<String>, String> {
        let connection = session()?;
        let proxy = DBusProxy::new(&connection).map_err(|error| error.to_string())?;
        let names = proxy.list_names().map_err(|error| error.to_string())?;
        let mut players: Vec<String> = names
            .iter()
            .map(|name| name.to_string())
            .filter(|name| name.starts_with(MPRIS_PREFIX))
            .collect();
        players.sort();
        Ok(players)
    }

    fn mpris_state(&self, bus_name: &str) -> Result<PlayerState, String> {
        let connection = session()?;
        let player = get_all(&connection, bus_name, MPRIS_PLAYER)?;
        let root = get_all(&connection, bus_name, "org.mpris.MediaPlayer2").unwrap_or_default();
        let metadata: HashMap<String, OwnedValue> = player
            .get("Metadata")
            .and_then(|value| value.try_clone().ok())
            .and_then(|value| HashMap::<String, OwnedValue>::try_from(value).ok())
            .unwrap_or_default();
        Ok(PlayerState {
            bus_name: bus_name.to_string(),
            identity: root
                .get("Identity")
                .and_then(text_of)
                .unwrap_or_else(|| bus_name.trim_start_matches(MPRIS_PREFIX).to_string()),
            status: player
                .get("PlaybackStatus")
                .and_then(text_of)
                .unwrap_or_else(|| "Stopped".to_string()),
            title: metadata.get("xesam:title").and_then(text_of),
            artists: metadata
                .get("xesam:artist")
                .map(strings_of)
                .unwrap_or_default(),
            album: metadata.get("xesam:album").and_then(text_of),
            position_us: player.get("Position").and_then(int_of),
            length_us: metadata.get("mpris:length").and_then(int_of),
            can_seek: player
                .get("CanSeek")
                .and_then(|value| value.downcast_ref::<bool>().ok())
                .unwrap_or(false),
        })
    }

    fn mpris_control(&self, bus_name: &str, method: &str) -> Result<(), String> {
        let connection = session()?;
        connection
            .call_method(Some(bus_name), MPRIS_PATH, Some(MPRIS_PLAYER), method, &())
            .map(|_| ())
            .map_err(|error| format!("{method} failed: {error}"))
    }

    fn mpris_seek(&self, bus_name: &str, offset_us: i64) -> Result<(), String> {
        let connection = session()?;
        connection
            .call_method(
                Some(bus_name),
                MPRIS_PATH,
                Some(MPRIS_PLAYER),
                "Seek",
                &(offset_us,),
            )
            .map(|_| ())
            .map_err(|error| format!("Seek failed: {error}"))
    }

    fn lock_screen(&self) -> Result<(), String> {
        let connection = session()?;
        let mut last = String::new();
        for path in ["/ScreenSaver", "/org/freedesktop/ScreenSaver"] {
            match connection.call_method(
                Some("org.freedesktop.ScreenSaver"),
                path,
                Some("org.freedesktop.ScreenSaver"),
                "Lock",
                &(),
            ) {
                Ok(_) => return Ok(()),
                Err(error) => last = error.to_string(),
            }
        }
        Err(last)
    }

    fn notify(&self, notification: &Notification) -> Result<u32, String> {
        let connection = session()?;
        let mut hints: HashMap<&str, Value<'_>> = HashMap::new();
        hints.insert("urgency", Value::U8(notification.urgency));
        let actions: Vec<&str> = Vec::new();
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
            .map_err(|error| error.to_string())?;
        reply
            .body()
            .deserialize::<u32>()
            .map_err(|error| error.to_string())
    }

    fn notify_actions(
        &self,
        notification: &Notification,
        wait: Duration,
        token: &str,
    ) -> Result<Posted, String> {
        super::actions::post(notification, wait, token)
    }

    fn klipper_present(&self) -> bool {
        let Ok(connection) = session() else {
            return false;
        };
        let Ok(proxy) = DBusProxy::new(&connection) else {
            return false;
        };
        BusName::try_from("org.kde.klipper")
            .is_ok_and(|name| proxy.name_has_owner(name).unwrap_or(false))
    }

    fn klipper_get(&self) -> Result<String, String> {
        let connection = session()?;
        let reply = connection
            .call_method(
                Some("org.kde.klipper"),
                "/klipper",
                Some("org.kde.klipper.klipper"),
                "getClipboardContents",
                &(),
            )
            .map_err(|error| error.to_string())?;
        reply
            .body()
            .deserialize::<String>()
            .map_err(|error| error.to_string())
    }

    fn klipper_set(&self, text: &str) -> Result<(), String> {
        let connection = session()?;
        connection
            .call_method(
                Some("org.kde.klipper"),
                "/klipper",
                Some("org.kde.klipper.klipper"),
                "setClipboardContents",
                &(text,),
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn kwin_present(&self) -> bool {
        let Ok(connection) = session() else {
            return false;
        };
        let Ok(proxy) = DBusProxy::new(&connection) else {
            return false;
        };
        BusName::try_from("org.kde.KWin")
            .ok()
            .is_some_and(|name| proxy.name_has_owner(name).unwrap_or(false))
    }

    fn kwin_run(&self, body: &str) -> Result<String, String> {
        run_kwin_script(body)
    }
}

struct Sink(Mutex<Sender<String>>);

#[zbus::interface(name = "org.jarvis.PcWindows")]
impl Sink {
    fn report(&self, payload: String) {
        if let Ok(sender) = self.0.lock() {
            let _ = sender.send(payload);
        }
    }
}

fn unique() -> String {
    format!("{}_{}", std::process::id(), fastrand::u32(..))
}

fn run_kwin_script(body: &str) -> Result<String, String> {
    let (sender, receiver) = channel();
    let tag = unique();
    let service = format!("org.jarvis.desktop.pc{tag}");
    let connection = connection::Builder::session()
        .and_then(|builder| builder.name(service.as_str()))
        .and_then(|builder| builder.serve_at("/pc", Sink(Mutex::new(sender))))
        .and_then(|builder| builder.build())
        .map_err(|error| format!("could not open a reply channel: {error}"))?;
    let source = format!(
        "function report(payload) {{ callDBus({service:?}, \"/pc\", \"org.jarvis.PcWindows\", \"Report\", payload); }}\n{body}"
    );
    let file = std::env::temp_dir().join(format!("jarvis-kwin-{tag}.js"));
    std::fs::write(&file, source)
        .map_err(|error| format!("could not write the script: {error}"))?;
    let plugin = format!("jarvis-pc-{tag}");
    let result = load_and_run(&connection, &file.to_string_lossy(), &plugin).and_then(|_| {
        receiver
            .recv_timeout(KWIN_TIMEOUT)
            .map_err(|_| "KWin did not answer in time".to_string())
    });
    let _ = connection.call_method(
        Some("org.kde.KWin"),
        "/Scripting",
        Some("org.kde.kwin.Scripting"),
        "unloadScript",
        &(plugin.as_str(),),
    );
    let _ = std::fs::remove_file(&file);
    result
}

fn load_and_run(connection: &Connection, file: &str, plugin: &str) -> Result<(), String> {
    let reply = connection
        .call_method(
            Some("org.kde.KWin"),
            "/Scripting",
            Some("org.kde.kwin.Scripting"),
            "loadScript",
            &(file, plugin),
        )
        .map_err(|error| format!("KWin refused the script: {error}"))?;
    let id: i32 = reply
        .body()
        .deserialize()
        .map_err(|error| error.to_string())?;
    if id < 0 {
        return Err("KWin could not load the script".to_string());
    }
    let mut last = String::new();
    for path in [format!("/Scripting/Script{id}"), format!("/{id}")] {
        match connection.call_method(
            Some("org.kde.KWin"),
            path.as_str(),
            Some("org.kde.kwin.Script"),
            "run",
            &(),
        ) {
            Ok(_) => return Ok(()),
            Err(error) => last = error.to_string(),
        }
    }
    Err(format!("KWin could not run the script: {last}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_returns_when_the_child_exits_even_if_a_grandchild_holds_the_pipes() {
        let started = Instant::now();
        let output = SystemRunner
            .run("sh", &["-c", "sleep 5 & echo launched"])
            .unwrap();
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(output.code, 0);
        assert_eq!(output.stdout.trim(), "launched");
    }
}
