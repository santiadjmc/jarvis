use serde_json::{json, Value};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use super::{action, number, text, Outcome, Params};

const MAX_LIST: usize = 100;
const PROTECTED: [&str; 23] = [
    "systemd",
    "init",
    "dbus-daemon",
    "dbus-broker",
    "dbus-broker-lau",
    "sshd",
    "login",
    "sddm",
    "sddm-helper",
    "gdm",
    "lightdm",
    "kwin_wayland",
    "kwin_x11",
    "plasmashell",
    "Xorg",
    "Xwayland",
    "pipewire",
    "wireplumber",
    "gnome-shell",
    "kded6",
    "polkitd",
    "NetworkManager",
    "jarvis-desktop",
];

pub fn is_protected(name: &str) -> bool {
    PROTECTED.iter().any(|p| p.eq_ignore_ascii_case(name))
}

fn signal_number(name: &str) -> Option<i32> {
    match name.to_ascii_uppercase().trim_start_matches("SIG") {
        "TERM" => Some(libc::SIGTERM),
        "KILL" => Some(libc::SIGKILL),
        "INT" => Some(libc::SIGINT),
        "HUP" => Some(libc::SIGHUP),
        "STOP" => Some(libc::SIGSTOP),
        "CONT" => Some(libc::SIGCONT),
        _ => None,
    }
}

fn snapshot() -> System {
    let mut system = System::new();
    let refresh = ProcessRefreshKind::nothing()
        .with_cpu()
        .with_memory()
        .with_user(UpdateKind::OnlyIfNotSet)
        .with_cmd(UpdateKind::OnlyIfNotSet)
        .with_exe(UpdateKind::OnlyIfNotSet)
        .with_cwd(UpdateKind::OnlyIfNotSet);
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh);
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh);
    system
}

fn euid() -> u32 {
    unsafe { libc::geteuid() }
}

fn own(process: &sysinfo::Process) -> bool {
    process.user_id().is_some_and(|uid| **uid == euid())
}

fn brief(process: &sysinfo::Process) -> Value {
    json!({
        "pid": process.pid().as_u32(),
        "name": process.name().to_string_lossy(),
        "cpuPercent": (process.cpu_usage() * 10.0).round() / 10.0,
        "memoryMb": process.memory() / (1024 * 1024),
        "own": own(process),
        "protected": is_protected(&process.name().to_string_lossy()),
    })
}

fn detail(system: &System, process: &sysinfo::Process) -> Value {
    let cmd: Vec<String> = process
        .cmd()
        .iter()
        .map(|part| part.to_string_lossy().into_owned())
        .collect();
    let mut value = brief(process);
    let extra = json!({
        "parent": process.parent().map(|p| p.as_u32()),
        "parentName": process.parent().and_then(|p| system.process(p)).map(|p| p.name().to_string_lossy().into_owned()),
        "status": format!("{:?}", process.status()),
        "exe": process.exe().map(|p| p.display().to_string()),
        "cwd": process.cwd().map(|p| p.display().to_string()),
        "command": super::redact::command(&cmd.join(" ")),
        "runTimeSeconds": process.run_time(),
        "startTime": process.start_time(),
        "untrusted": true,
    });
    if let (Some(base), Some(more)) = (value.as_object_mut(), extra.as_object()) {
        base.extend(more.clone());
    }
    value
}

fn pid_param(params: &Params) -> Result<u32, String> {
    let n = number(params, "pid").ok_or("pid is required")?;
    if n.fract() != 0.0 || n < 2.0 || n > i32::MAX as f64 {
        return Err("pid must be a whole number above 1".into());
    }
    Ok(n as u32)
}

pub fn run(params: &Params, risk: Option<&str>) -> Outcome {
    let act = match action(params, &["list", "inspect", "kill"]) {
        Ok(a) => a,
        Err(e) => return Outcome::fail(e),
    };
    let result = match act.as_str() {
        "list" => list(params),
        "inspect" => pid_param(params).and_then(inspect),
        _ => kill(params, risk),
    };
    result.into()
}

fn list(params: &Params) -> Result<Value, String> {
    let limit = number(params, "limit")
        .map(|n| (n as usize).clamp(1, MAX_LIST))
        .unwrap_or(25);
    let filter = text(params, "name").map(|n| n.to_lowercase());
    let sort_memory = text(params, "sort").is_some_and(|s| s.eq_ignore_ascii_case("memory"));
    let all = matches!(params.get("all"), Some(Value::Bool(true)));
    let system = snapshot();
    let mut rows: Vec<_> = system
        .processes()
        .values()
        .filter(|p| all || own(p))
        .filter(|p| {
            filter
                .as_ref()
                .is_none_or(|f| p.name().to_string_lossy().to_lowercase().contains(f))
        })
        .collect();
    if sort_memory {
        rows.sort_by_key(|p| std::cmp::Reverse(p.memory()));
    } else {
        rows.sort_by(|a, b| b.cpu_usage().total_cmp(&a.cpu_usage()));
    }
    let total = rows.len();
    let items: Vec<Value> = rows.into_iter().take(limit).map(brief).collect();
    Ok(json!({"total": total, "processes": items}))
}

fn inspect(pid: u32) -> Result<Value, String> {
    let system = snapshot();
    let process = system
        .process(Pid::from_u32(pid))
        .ok_or_else(|| format!("no process with pid {pid}"))?;
    Ok(detail(&system, process))
}

fn kill(params: &Params, risk: Option<&str>) -> Result<Value, String> {
    let pid = pid_param(params)?;
    let signal_name = text(params, "signal").unwrap_or_else(|| "TERM".into());
    let signal = signal_number(&signal_name).ok_or_else(|| {
        format!("unknown signal '{signal_name}', use TERM, KILL, INT, HUP, STOP or CONT")
    })?;
    let force = matches!(params.get("force"), Some(Value::Bool(true)));
    let system = snapshot();
    let process = system
        .process(Pid::from_u32(pid))
        .ok_or_else(|| format!("no process with pid {pid}"))?;
    let name = process.name().to_string_lossy().into_owned();
    if pid == std::process::id() || is_ancestor(&system, pid) {
        return Err("Jarvis will not stop itself or the processes that started it".into());
    }
    if !own(process) {
        return Err(format!("process {pid} ({name}) belongs to another user"));
    }
    if let Some(expect) = text(params, "expectName") {
        if !name.to_lowercase().contains(&expect.to_lowercase()) {
            return Err(format!(
                "process {pid} is now '{name}', not '{expect}', it was probably replaced"
            ));
        }
    }
    if is_protected(&name) && !(force && risk == Some("R3")) {
        return Err(format!(
            "{name} is a protected system process; stopping it needs force=true and approval at the highest risk level"
        ));
    }
    if signal == libc::SIGKILL && risk == Some("R2") && is_protected(&name) {
        return Err("killing a protected process needs the highest risk level".into());
    }
    let ret = unsafe { libc::kill(pid as i32, signal) };
    if ret != 0 {
        return Err(format!(
            "could not signal process {pid}: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(json!({"pid": pid, "name": name, "signal": signal_name.to_ascii_uppercase(), "sent": true}))
}

fn is_ancestor(system: &System, pid: u32) -> bool {
    let mut current = Pid::from_u32(std::process::id());
    for _ in 0..64 {
        let Some(parent) = system.process(current).and_then(|p| p.parent()) else {
            return false;
        };
        if parent.as_u32() == pid {
            return true;
        }
        current = parent;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    fn params(value: Value) -> Params {
        value.as_object().cloned().unwrap()
    }

    fn sleeper() -> std::process::Child {
        Command::new("sleep")
            .arg("60")
            .stdin(Stdio::null())
            .spawn()
            .unwrap()
    }

    #[test]
    fn lists_and_filters_own_processes() {
        let mut child = sleeper();
        let out = run(&params(json!({"action": "list", "name": "sleep"})), None);
        let data = out.data.unwrap();
        let pids: Vec<u64> = data["processes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["pid"].as_u64().unwrap())
            .collect();
        assert!(pids.contains(&(child.id() as u64)));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn inspect_returns_a_redacted_command_line() {
        let mut child = Command::new("sleep")
            .arg("61")
            .env("X", "1")
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let out = run(
            &params(json!({"action": "inspect", "pid": child.id()})),
            None,
        );
        let data = out.data.unwrap();
        assert_eq!(data["name"], "sleep");
        assert_eq!(data["command"], "sleep 61");
        assert_eq!(data["untrusted"], true);
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn kills_by_pid_only() {
        let mut child = sleeper();
        let out = run(
            &params(json!({"action": "kill", "pid": child.id(), "expectName": "sleep"})),
            Some("R2"),
        );
        assert!(out.success, "{:?}", out.error);
        assert!(child.wait().is_ok());
    }

    #[test]
    fn a_name_instead_of_a_pid_is_refused() {
        let out = run(
            &params(json!({"action": "kill", "pid": "sleep"})),
            Some("R2"),
        );
        assert!(!out.success);
    }

    #[test]
    fn a_replaced_pid_is_not_signalled() {
        let mut child = sleeper();
        let out = run(
            &params(json!({"action": "kill", "pid": child.id(), "expectName": "firefox"})),
            Some("R2"),
        );
        assert!(out.error.unwrap().contains("replaced"));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn init_and_jarvis_itself_are_never_touched() {
        assert!(!run(&params(json!({"action": "kill", "pid": 1})), Some("R3")).success);
        let own_pid = std::process::id();
        let out = run(
            &params(json!({"action": "kill", "pid": own_pid, "force": true})),
            Some("R3"),
        );
        assert!(!out.success);
    }

    #[test]
    fn protected_names_need_force_and_the_top_tier() {
        assert!(is_protected("kwin_wayland"));
        assert!(!is_protected("firefox"));
        assert!(is_protected("sshd"));
    }

    #[test]
    fn unknown_signals_are_rejected() {
        let out = run(
            &params(json!({"action": "kill", "pid": 4242, "signal": "BANG"})),
            Some("R2"),
        );
        assert!(out.error.unwrap().contains("unknown signal"));
    }
}
