use serde_json::{json, Value};

use super::env::Env;
use super::{action, number, text, Outcome, Params};

const SUFFIXES: [&str; 5] = [".service", ".timer", ".socket", ".target", ".path"];
const PROTECTED: [&str; 9] = [
    "dbus",
    "graphical-session",
    "xdg-desktop-portal",
    "pipewire",
    "wireplumber",
    "plasma-",
    "kwin",
    "gpg-agent",
    "ssh-agent",
];
const MAX_OUTPUT: usize = 24 * 1024;
const MAX_LINES: usize = 200;

pub fn unit_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() || name.len() > 128 {
        return Err("unit name is empty or too long".into());
    }
    if name.starts_with('-') || name.starts_with('.') || name.contains("..") {
        return Err("unit name is not valid".into());
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || ":_.@-\\".contains(c))
    {
        return Err("unit name may only contain letters, digits and : _ . @ -".into());
    }
    if SUFFIXES.iter().any(|s| name.ends_with(s)) {
        Ok(name.to_string())
    } else if name.contains('.') {
        Err(format!("unit type must be one of {}", SUFFIXES.join(" ")))
    } else {
        Ok(format!("{name}.service"))
    }
}

fn is_protected(unit: &str) -> bool {
    let lower = unit.to_ascii_lowercase();
    lower.starts_with("jarvis") || PROTECTED.iter().any(|p| lower.starts_with(p))
}

fn clip(text: &str) -> (String, bool) {
    if text.len() <= MAX_OUTPUT {
        return (text.to_string(), false);
    }
    let mut start = text.len() - MAX_OUTPUT;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    (
        format!("[... earlier output cut ...]\n{}", &text[start..]),
        true,
    )
}

fn parse_show(output: &str) -> Value {
    let mut map = serde_json::Map::new();
    for line in output.lines() {
        if let Some((key, value)) = line.split_once('=') {
            map.insert(key.to_string(), Value::String(value.to_string()));
        }
    }
    Value::Object(map)
}

pub fn run(env: &Env<'_>, params: &Params, risk: Option<&str>) -> Outcome {
    if !env.runner.exists("systemctl") {
        return Outcome::fail("systemctl is not available on this computer");
    }
    let act = match action(
        params,
        &[
            "list", "status", "journal", "start", "stop", "restart", "enable", "disable",
        ],
    ) {
        Ok(a) => a,
        Err(e) => return Outcome::fail(e),
    };
    let system_scope = match text(params, "scope").as_deref() {
        None | Some("user") => false,
        Some("system") => true,
        Some(other) => {
            return Outcome::fail(format!("unknown scope '{other}', use user or system"))
        }
    };
    let readonly = matches!(act.as_str(), "list" | "status" | "journal");
    if system_scope && !readonly {
        return Outcome::fail("system units are read-only, only list, status and journal work");
    }
    let result = match act.as_str() {
        "list" => list(env, params, system_scope),
        "journal" => journal(env, params, system_scope),
        "status" => unit(params).and_then(|u| status(env, &u, system_scope)),
        _ => unit(params).and_then(|u| change(env, &act, &u, params, risk)),
    };
    result.into()
}

fn unit(params: &Params) -> Result<String, String> {
    unit_name(&text(params, "unit").ok_or("unit is required")?)
}

fn scope_args<'a>(system: bool) -> Vec<&'a str> {
    if system {
        Vec::new()
    } else {
        vec!["--user"]
    }
}

fn list(env: &Env<'_>, params: &Params, system: bool) -> Result<Value, String> {
    let mut args = scope_args(system);
    args.extend([
        "list-units",
        "--all",
        "--no-legend",
        "--plain",
        "--no-pager",
        "--type=service,timer,socket",
    ]);
    let out = env.runner.run("systemctl", &args)?;
    if out.code != 0 {
        return Err(failure("systemctl list-units", &out.stderr));
    }
    let filter = text(params, "filter").map(|f| f.to_lowercase());
    let units: Vec<Value> = out
        .stdout
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let name = parts.next()?;
            let load = parts.next()?;
            let active = parts.next()?;
            let sub = parts.next()?;
            let description = parts.collect::<Vec<_>>().join(" ");
            Some(json!({"unit": name, "load": load, "active": active, "sub": sub, "description": description}))
        })
        .filter(|u| {
            filter
                .as_ref()
                .is_none_or(|f| u["unit"].as_str().unwrap_or("").to_lowercase().contains(f))
        })
        .take(150)
        .collect();
    Ok(json!({"scope": if system {"system"} else {"user"}, "units": units}))
}

fn status(env: &Env<'_>, unit: &str, system: bool) -> Result<Value, String> {
    let mut args = scope_args(system);
    args.extend([
        "show",
        "--no-pager",
        "-p",
        "Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,FragmentPath,ActiveEnterTimestamp,Result",
        unit,
    ]);
    let out = env.runner.run("systemctl", &args)?;
    if out.code != 0 {
        return Err(failure("systemctl show", &out.stderr));
    }
    let mut value = parse_show(&out.stdout);
    if let Some(map) = value.as_object_mut() {
        map.insert(
            "scope".into(),
            json!(if system { "system" } else { "user" }),
        );
    }
    Ok(value)
}

fn change(
    env: &Env<'_>,
    act: &str,
    unit: &str,
    params: &Params,
    risk: Option<&str>,
) -> Result<Value, String> {
    let force = matches!(params.get("force"), Some(Value::Bool(true)));
    if is_protected(unit) && !(force && risk == Some("R3")) {
        return Err(format!(
            "{unit} is part of the session or Jarvis itself; changing it needs force=true and approval at the highest risk level"
        ));
    }
    if matches!(act, "enable" | "disable") && risk != Some("R3") {
        return Err("enabling or disabling a unit changes what starts at login and needs approval at the highest risk level".into());
    }
    let out = env.runner.run("systemctl", &["--user", act, unit])?;
    if out.code != 0 {
        return Err(failure(&format!("systemctl {act}"), &out.stderr));
    }
    let state = status(env, unit, false).unwrap_or(Value::Null);
    Ok(json!({"unit": unit, "action": act, "done": true, "state": state}))
}

fn journal(env: &Env<'_>, params: &Params, system: bool) -> Result<Value, String> {
    let unit = unit(params)?;
    let lines = number(params, "lines")
        .map(|n| (n as usize).clamp(1, MAX_LINES))
        .unwrap_or(50)
        .to_string();
    let mut args = scope_args(system);
    args.extend(["-u", &unit, "-n", &lines, "--no-pager", "-o", "short-iso"]);
    let out = env.runner.run("journalctl", &args)?;
    if out.code != 0 {
        return Err(failure("journalctl", &out.stderr));
    }
    let (log, cut) = clip(&out.stdout);
    Ok(json!({"unit": unit, "log": log, "cut": cut, "untrusted": true}))
}

fn failure(what: &str, stderr: &str) -> String {
    let message = stderr.trim();
    if message.is_empty() {
        format!("{what} failed")
    } else {
        format!(
            "{what} failed: {}",
            message.chars().take(300).collect::<String>()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;

    fn call(fakes: &Fakes, value: Value, risk: Option<&str>) -> Outcome {
        run(&fakes.env(), value.as_object().unwrap(), risk)
    }

    fn fakes() -> Fakes {
        Fakes {
            runner: super::super::env::fake::FakeRunner::with_tools(&["systemctl", "journalctl"]),
            ..Fakes::default()
        }
    }

    #[test]
    fn unit_names_are_validated_and_suffixed() {
        assert_eq!(unit_name("syncthing").unwrap(), "syncthing.service");
        assert_eq!(unit_name("backup.timer").unwrap(), "backup.timer");
        assert_eq!(unit_name("app@1.service").unwrap(), "app@1.service");
        assert!(unit_name("--now").is_err());
        assert!(unit_name("a b").is_err());
        assert!(unit_name("a;rm").is_err());
        assert!(unit_name("x.exe").is_err());
        assert!(unit_name("").is_err());
    }

    #[test]
    fn start_runs_in_the_user_manager_and_reports_state() {
        let f = fakes();
        f.runner.reply(
            "systemctl --user show --no-pager -p Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,FragmentPath,ActiveEnterTimestamp,Result syncthing.service",
            0,
            "Id=syncthing.service\nActiveState=active\n",
        );
        let out = call(
            &f,
            json!({"action": "start", "unit": "syncthing"}),
            Some("R2"),
        );
        assert!(out.success, "{:?}", out.error);
        assert_eq!(out.data.unwrap()["state"]["ActiveState"], "active");
        assert!(f.runner.calls()[0].starts_with("systemctl --user start syncthing.service"));
    }

    #[test]
    fn system_units_are_read_only() {
        let f = fakes();
        let out = call(
            &f,
            json!({"action": "restart", "unit": "sshd", "scope": "system"}),
            Some("R3"),
        );
        assert!(out.error.unwrap().contains("read-only"));
        assert!(f.runner.calls().is_empty());
    }

    #[test]
    fn enabling_needs_the_top_tier() {
        let f = fakes();
        let refused = call(&f, json!({"action": "enable", "unit": "x"}), Some("R2"));
        assert!(refused.error.unwrap().contains("highest risk"));
        assert!(f.runner.calls().is_empty());
        let allowed = call(&f, json!({"action": "enable", "unit": "x"}), Some("R3"));
        assert!(allowed.success);
    }

    #[test]
    fn session_units_and_jarvis_are_protected() {
        let f = fakes();
        for unit in [
            "pipewire.service",
            "jarvis-agent.service",
            "plasma-kwin_wayland",
        ] {
            let out = call(&f, json!({"action": "stop", "unit": unit}), Some("R2"));
            assert!(out.error.unwrap().contains("force=true"), "{unit}");
        }
        let forced = call(
            &f,
            json!({"action": "stop", "unit": "pipewire", "force": true}),
            Some("R3"),
        );
        assert!(forced.success);
    }

    #[test]
    fn journal_is_tailed_capped_and_marked_untrusted() {
        let f = fakes();
        f.runner.reply(
            "journalctl --user -u app.service -n 5 --no-pager -o short-iso",
            0,
            "line one\nline two\n",
        );
        let out = call(
            &f,
            json!({"action": "journal", "unit": "app", "lines": 5}),
            Some("R0"),
        );
        let data = out.data.unwrap();
        assert_eq!(data["log"], "line one\nline two\n");
        assert_eq!(data["untrusted"], true);
    }

    #[test]
    fn list_parses_and_filters() {
        let f = fakes();
        f.runner.reply(
            "systemctl --user list-units --all --no-legend --plain --no-pager --type=service,timer,socket",
            0,
            "a.service loaded active running Alpha thing\nb.timer loaded inactive dead Beta\n",
        );
        let out = call(&f, json!({"action": "list", "filter": "alpha"}), Some("R0"));
        let units = &out.data.unwrap()["units"];
        assert_eq!(units.as_array().unwrap().len(), 0);
        let out = call(&f, json!({"action": "list", "filter": "a.s"}), Some("R0"));
        assert_eq!(out.data.unwrap()["units"][0]["description"], "Alpha thing");
    }

    #[test]
    fn missing_systemctl_is_reported() {
        let f = Fakes::default();
        let out = call(&f, json!({"action": "list"}), None);
        assert!(out.error.unwrap().contains("not available"));
    }
}
