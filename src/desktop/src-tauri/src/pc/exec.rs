use std::collections::HashMap;
use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::appenv;
use super::{number, text, Outcome, Params};
use crate::control::kill::KillSwitch;

const DEFAULT_TIMEOUT: f64 = 30.0;
const MAX_TIMEOUT: f64 = 300.0;
const DEFAULT_OUTPUT: usize = 64 * 1024;
const MAX_OUTPUT: usize = 256 * 1024;
const TERM_GRACE: Duration = Duration::from_secs(2);
const DRAIN_GRACE: Duration = Duration::from_millis(500);
const BLOCKED_ENV: [&str; 8] = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG",
    "PATH",
    "SHELL",
    "IFS",
    "BASH_ENV",
];
const SECRET_FRAGMENTS: [&str; 8] = [
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "API_KEY",
    "APIKEY",
    "PRIVATE_KEY",
];
const ELEVATORS: [&str; 5] = ["sudo", "pkexec", "doas", "su", "run0"];

pub fn split_command(line: &str) -> Result<Vec<String>, String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    current.push(c);
                }
            }
            Some(_) => match c {
                '"' => quote = None,
                '\\' => match chars.next() {
                    Some(n) if matches!(n, '"' | '\\' | '$' | '`') => current.push(n),
                    Some(n) => {
                        current.push('\\');
                        current.push(n);
                    }
                    None => return Err("the command ends with a dangling backslash".into()),
                },
                _ => current.push(c),
            },
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    started = true;
                }
                '\\' => match chars.next() {
                    Some(n) => {
                        current.push(n);
                        started = true;
                    }
                    None => return Err("the command ends with a dangling backslash".into()),
                },
                c if c.is_whitespace() => {
                    if started || !current.is_empty() {
                        words.push(std::mem::take(&mut current));
                        started = false;
                    }
                }
                _ => current.push(c),
            },
        }
    }
    if quote.is_some() {
        return Err("the command has an unclosed quote".into());
    }
    if started || !current.is_empty() {
        words.push(current);
    }
    Ok(words)
}

fn words_of(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.'))
        .filter(|w| !w.is_empty())
}

pub fn needs_elevation_approval(line: &str) -> bool {
    words_of(line).any(|word| ELEVATORS.contains(&word))
}

fn clean_env(extra: &HashMap<String, String>) -> Vec<(String, String)> {
    let mut vars: Vec<(String, String)> = std::env::vars()
        .filter(|(key, _)| {
            let upper = key.to_ascii_uppercase();
            !upper.starts_with("JARVIS_")
                && !SECRET_FRAGMENTS.iter().any(|frag| upper.contains(frag))
        })
        .collect();
    for (key, value) in extra {
        vars.retain(|(k, _)| k != key);
        vars.push((key.clone(), value.clone()));
    }
    vars
}

fn parse_env(params: &Params) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::new();
    let Some(value) = params.get("env") else {
        return Ok(out);
    };
    let Some(map) = value.as_object() else {
        return Err("env must be an object of strings".into());
    };
    for (key, value) in map {
        let valid = !key.is_empty()
            && key.len() <= 64
            && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            && !key.starts_with(|c: char| c.is_ascii_digit());
        if !valid {
            return Err(format!("'{key}' is not a valid environment variable name"));
        }
        let upper = key.to_ascii_uppercase();
        if BLOCKED_ENV.contains(&upper.as_str()) || upper.starts_with("JARVIS_") {
            return Err(format!("{key} cannot be overridden"));
        }
        let Some(value) = value.as_str() else {
            return Err(format!("env {key} must be a string"));
        };
        if value.len() > 4096 {
            return Err(format!("env {key} is too long"));
        }
        out.insert(key.clone(), value.to_string());
    }
    Ok(out)
}

struct Capture {
    head: Vec<u8>,
    tail: Vec<u8>,
    head_cap: usize,
    tail_cap: usize,
    total: usize,
}

impl Capture {
    fn new(cap: usize) -> Self {
        let head_cap = cap / 4;
        Self {
            head: Vec::new(),
            tail: Vec::new(),
            head_cap,
            tail_cap: cap - head_cap,
            total: 0,
        }
    }

    fn push(&mut self, mut chunk: &[u8]) {
        self.total += chunk.len();
        if self.head.len() < self.head_cap {
            let take = (self.head_cap - self.head.len()).min(chunk.len());
            self.head.extend_from_slice(&chunk[..take]);
            chunk = &chunk[take..];
        }
        if chunk.is_empty() {
            return;
        }
        self.tail.extend_from_slice(chunk);
        if self.tail.len() > self.tail_cap * 2 {
            let cut = self.tail.len() - self.tail_cap;
            self.tail.drain(..cut);
        }
    }

    fn render(&self) -> (String, bool) {
        let mut tail: &[u8] = &self.tail;
        if tail.len() > self.tail_cap {
            tail = &tail[tail.len() - self.tail_cap..];
        }
        let kept = self.head.len() + tail.len();
        if kept >= self.total {
            let mut all = self.head.clone();
            all.extend_from_slice(tail);
            return (String::from_utf8_lossy(&all).into_owned(), false);
        }
        let skipped = self.total - kept;
        let mut out = String::from_utf8_lossy(&self.head).into_owned();
        out.push_str(&format!("\n[... {skipped} bytes truncated ...]\n"));
        out.push_str(&String::from_utf8_lossy(tail));
        (out, true)
    }
}

struct Drain {
    capture: Arc<Mutex<Capture>>,
    handle: std::thread::JoinHandle<()>,
}

fn drain<R: Read + Send + 'static>(stream: Option<R>, cap: usize) -> Drain {
    let capture = Arc::new(Mutex::new(Capture::new(cap)));
    let sink = capture.clone();
    let handle = std::thread::spawn(move || {
        let Some(mut stream) = stream else {
            return;
        };
        let mut chunk = [0u8; 8192];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => sink
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(&chunk[..read]),
            }
        }
    });
    Drain { capture, handle }
}

impl Drain {
    fn finish(self) -> (String, bool) {
        let deadline = Instant::now() + DRAIN_GRACE;
        while !self.handle.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let rendered = self
            .capture
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .render();
        rendered
    }
}

fn signal_group(pgid: i32, signal: i32) {
    unsafe {
        libc::killpg(pgid, signal);
    }
}

fn stop_group(child: &mut std::process::Child, pgid: i32) {
    signal_group(pgid, libc::SIGTERM);
    let deadline = Instant::now() + TERM_GRACE;
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            signal_group(pgid, libc::SIGKILL);
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    signal_group(pgid, libc::SIGKILL);
    let _ = child.wait();
}

struct Plan {
    argv: Vec<String>,
    display: String,
    shell: bool,
    cwd: Option<PathBuf>,
    env: HashMap<String, String>,
    timeout: Duration,
    cap: usize,
}

fn plan(params: &Params, risk: Option<&str>) -> Result<Plan, String> {
    let shell = matches!(params.get("shell"), Some(Value::Bool(true)));
    let command = text(params, "command");
    let argv_param = params.get("argv").and_then(Value::as_array);
    let (argv, display) = match (command, argv_param) {
        (Some(_), Some(_)) => return Err("pass either command or argv, not both".into()),
        (None, None) => return Err("command is required".into()),
        (Some(line), None) => {
            if line.len() > 8192 {
                return Err("command is longer than 8192 characters".into());
            }
            if shell {
                (
                    vec!["/bin/sh".to_string(), "-c".to_string(), line.clone()],
                    line,
                )
            } else {
                let words = split_command(&line)?;
                (words, line)
            }
        }
        (None, Some(items)) => {
            if shell {
                return Err("shell mode takes command, not argv".into());
            }
            let mut words = Vec::new();
            for item in items {
                let Some(word) = item.as_str() else {
                    return Err("argv must contain only strings".into());
                };
                words.push(word.to_string());
            }
            let display = words.join(" ");
            (words, display)
        }
    };
    if argv.is_empty() || argv[0].is_empty() {
        return Err("command is empty".into());
    }
    if needs_elevation_approval(&display) && risk != Some("R3") {
        return Err(
            "Commands that use sudo, pkexec, doas or su need explicit approval at the highest risk level, ask the owner".into(),
        );
    }
    let cwd = match text(params, "cwd") {
        Some(dir) => {
            let path = super::paths::expand(&dir)?;
            if !path.is_dir() {
                return Err(format!("cwd {} is not a directory", path.display()));
            }
            Some(path)
        }
        None => None,
    };
    let timeout = match number(params, "timeoutSeconds") {
        None => DEFAULT_TIMEOUT,
        Some(t) if t > 0.0 && t <= MAX_TIMEOUT => t,
        Some(_) => {
            return Err(format!(
                "timeoutSeconds must be between 1 and {MAX_TIMEOUT}"
            ))
        }
    };
    let cap = match number(params, "maxOutputBytes") {
        None => DEFAULT_OUTPUT,
        Some(n) if n >= 1024.0 && n <= MAX_OUTPUT as f64 => n as usize,
        Some(_) => {
            return Err(format!(
                "maxOutputBytes must be between 1024 and {MAX_OUTPUT}"
            ))
        }
    };
    Ok(Plan {
        argv,
        display,
        shell,
        cwd,
        env: parse_env(params)?,
        timeout: Duration::from_millis((timeout * 1000.0) as u64),
        cap,
    })
}

pub fn run(params: &Params, risk: Option<&str>) -> Outcome {
    match plan(params, risk).and_then(|p| execute(p, crate::control::kill::global())) {
        Ok(data) => Outcome::ok(data),
        Err(error) => Outcome::fail(error),
    }
}

fn execute(plan: Plan, kill: &KillSwitch) -> Result<Value, String> {
    if kill.is_killed() {
        return Err("Device control is switched off on this computer.".into());
    }
    let mut command = Command::new(&plan.argv[0]);
    command.args(&plan.argv[1..]);
    appenv::apply(&mut command);
    command.env_clear();
    command.envs(clean_env(&plan.env));
    appenv::apply(&mut command);
    for (key, value) in &plan.env {
        command.env(key, value);
    }
    if let Some(dir) = &plan.cwd {
        command.current_dir(dir);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let started = Instant::now();
    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start {}: {error}", plan.argv[0]))?;
    let pgid = child.id() as i32;
    let stdout = drain(child.stdout.take(), plan.cap);
    let stderr = drain(child.stderr.take(), plan.cap);
    let deadline = started + plan.timeout;
    let mut timed_out = false;
    let mut killed = false;
    let status = loop {
        if kill.is_killed() {
            killed = true;
            stop_group(&mut child, pgid);
            break child.wait().ok();
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                signal_group(pgid, libc::SIGKILL);
                break Some(status);
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15));
            }
            Ok(None) => {
                timed_out = true;
                stop_group(&mut child, pgid);
                break child.wait().ok();
            }
            Err(error) => return Err(format!("{} failed: {error}", plan.argv[0])),
        }
    };
    let (out, out_cut) = stdout.finish();
    let (err, err_cut) = stderr.finish();
    let code = status.and_then(|s| s.code());
    let signal = status.and_then(|s| s.signal());
    Ok(json!({
        "command": super::redact::command(&plan.display),
        "shell": plan.shell,
        "exitCode": code,
        "signal": signal,
        "timedOut": timed_out,
        "killed": killed,
        "pgid": pgid,
        "durationMs": started.elapsed().as_millis() as u64,
        "stdout": out,
        "stderr": err,
        "stdoutTruncated": out_cut,
        "stderrTruncated": err_cut,
        "untrusted": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(value: Value) -> Params {
        value.as_object().cloned().unwrap()
    }

    fn data(outcome: Outcome) -> Value {
        assert!(outcome.success, "{:?}", outcome.error);
        outcome.data.unwrap()
    }

    #[test]
    fn splits_like_a_shell_without_expanding_anything() {
        assert_eq!(
            split_command(r#"echo "a b" 'c $HOME' d\ e $(id)"#).unwrap(),
            vec!["echo", "a b", "c $HOME", "d e", "$(id)"]
        );
        assert_eq!(split_command("echo ''").unwrap(), vec!["echo", ""]);
        assert!(split_command("echo 'x").is_err());
        assert!(split_command("echo x\\").is_err());
    }

    #[test]
    fn elevation_words_are_found_anywhere() {
        assert!(needs_elevation_approval("sudo rm x"));
        assert!(needs_elevation_approval("ls && pkexec id"));
        assert!(!needs_elevation_approval("echo pseudo sumo"));
    }

    #[test]
    fn runs_a_command_and_captures_output() {
        let out = data(run(&params(json!({"command": "echo hello"})), None));
        assert_eq!(out["stdout"], "hello\n");
        assert_eq!(out["exitCode"], 0);
        assert_eq!(out["timedOut"], false);
    }

    #[test]
    fn metacharacters_are_data_without_shell_mode() {
        let out = data(run(
            &params(json!({"command": "echo a; echo b $(id)"})),
            None,
        ));
        assert_eq!(out["stdout"], "a; echo b $(id)\n");
    }

    #[test]
    fn shell_mode_runs_pipelines() {
        let out = data(run(
            &params(json!({"command": "echo one | tr a-z A-Z", "shell": true})),
            None,
        ));
        assert_eq!(out["stdout"], "ONE\n");
    }

    #[test]
    fn reports_exit_codes_and_stderr() {
        let out = data(run(
            &params(json!({"command": "echo bad >&2; exit 3", "shell": true})),
            None,
        ));
        assert_eq!(out["exitCode"], 3);
        assert_eq!(out["stderr"], "bad\n");
    }

    #[test]
    fn a_timeout_kills_the_whole_group() {
        let started = Instant::now();
        let out = data(run(
            &params(json!({"command": "sleep 30 & sleep 30", "shell": true, "timeoutSeconds": 1})),
            None,
        ));
        assert_eq!(out["timedOut"], true);
        assert!(started.elapsed() < Duration::from_secs(8));
    }

    #[test]
    fn output_is_capped_with_a_marker() {
        let out = data(run(
            &params(
                json!({"command": "head -c 200000 /dev/zero | tr '\\0' x", "shell": true, "maxOutputBytes": 2048}),
            ),
            None,
        ));
        let text = out["stdout"].as_str().unwrap();
        assert!(text.len() < 3000);
        assert!(text.contains("bytes truncated"));
        assert_eq!(out["stdoutTruncated"], true);
    }

    #[test]
    fn cwd_and_env_apply_and_secrets_are_scrubbed() {
        std::env::set_var("PC_EXEC_TEST_TOKEN", "hunter2");
        let dir = std::env::temp_dir();
        let out = data(run(
            &params(json!({
                "command": "printf '%s|%s|%s' \"$PWD\" \"$FOO\" \"$PC_EXEC_TEST_TOKEN\"",
                "shell": true,
                "cwd": dir.to_string_lossy(),
                "env": {"FOO": "bar"}
            })),
            None,
        ));
        let line = out["stdout"].as_str().unwrap();
        assert!(line.ends_with("|bar|"), "{line}");
        assert!(line.starts_with(dir.to_string_lossy().trim_end_matches('/')));
    }

    #[test]
    fn dangerous_env_overrides_are_refused() {
        let out = run(
            &params(json!({"command": "id", "env": {"LD_PRELOAD": "/x.so"}})),
            None,
        );
        assert!(out.error.unwrap().contains("cannot be overridden"));
    }

    #[test]
    fn elevation_needs_the_highest_tier() {
        let refused = run(&params(json!({"command": "sudo -n true"})), Some("R2"));
        assert!(refused.error.unwrap().contains("explicit approval"));
    }

    #[test]
    fn bad_input_is_rejected() {
        assert!(run(&params(json!({})), None).error.is_some());
        assert!(run(&params(json!({"command": "id", "argv": ["id"]})), None)
            .error
            .is_some());
        assert!(
            run(&params(json!({"command": "id", "timeoutSeconds": 0})), None)
                .error
                .is_some()
        );
        assert!(
            run(&params(json!({"command": "/definitely/not/here"})), None)
                .error
                .unwrap()
                .contains("could not start")
        );
    }

    #[test]
    fn argv_form_runs_without_parsing() {
        let out = data(run(
            &params(json!({"argv": ["echo", "a b", "$HOME"]})),
            None,
        ));
        assert_eq!(out["stdout"], "a b $HOME\n");
    }

    #[test]
    fn the_kill_switch_stops_the_whole_group_at_once() {
        let kill = Arc::new(KillSwitch::new());
        let plan = plan(
            &params(
                json!({"command": "sleep 30 & sleep 30", "shell": true, "timeoutSeconds": 100}),
            ),
            None,
        )
        .unwrap();
        let switch = kill.clone();
        let puller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            switch.trigger("hotkey");
        });
        let started = Instant::now();
        let out = execute(plan, &kill).unwrap();
        puller.join().unwrap();
        assert_eq!(out["killed"], true);
        assert!(started.elapsed() < Duration::from_secs(5));
        let pgid = out["pgid"].as_i64().unwrap() as i32;
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(unsafe { libc::killpg(pgid, 0) }, -1);
    }

    #[test]
    fn nothing_starts_while_the_switch_is_pulled() {
        let kill = KillSwitch::new();
        kill.trigger("tray");
        let plan = plan(&params(json!({"command": "echo hi"})), None).unwrap();
        assert!(execute(plan, &kill).is_err());
    }
}
