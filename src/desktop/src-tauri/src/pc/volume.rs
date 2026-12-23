use serde_json::{json, Value};

use super::env::{Env, Runner};
use super::{action, number, Outcome, Params};

const ACTIONS: [&str; 6] = ["get", "set", "change", "mute", "unmute", "toggle_mute"];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Backend {
    Wpctl,
    Pactl,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Level {
    percent: u32,
    muted: bool,
}

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    run_inner(env, params).into()
}

fn run_inner(env: &Env<'_>, params: &Params) -> Result<Value, String> {
    let action = action(params, &ACTIONS)?;
    let backend = detect(env.runner)?;
    let current = read(env.runner, backend)?;
    match action.as_str() {
        "get" => return Ok(describe(current)),
        "set" => {
            let level = number(params, "level").ok_or("set needs level, from 0 to 100")?;
            set_level(env.runner, backend, clamp_checked(level)?)?;
        }
        "change" => {
            let delta = number(params, "delta").ok_or("change needs delta, e.g. -10 or 5")?;
            let target = (current.percent as f64 + delta).clamp(0.0, 100.0);
            set_level(env.runner, backend, target.round() as u32)?;
        }
        "mute" => set_mute(env.runner, backend, "1")?,
        "unmute" => set_mute(env.runner, backend, "0")?,
        _ => set_mute(env.runner, backend, "toggle")?,
    }
    Ok(describe(read(env.runner, backend)?))
}

fn clamp_checked(level: f64) -> Result<u32, String> {
    if !(0.0..=100.0).contains(&level) {
        return Err("level must be between 0 and 100".to_string());
    }
    Ok(level.round() as u32)
}

fn describe(level: Level) -> Value {
    json!({ "level": level.percent, "muted": level.muted })
}

fn detect(runner: &dyn Runner) -> Result<Backend, String> {
    if runner.exists("wpctl") {
        Ok(Backend::Wpctl)
    } else if runner.exists("pactl") {
        Ok(Backend::Pactl)
    } else {
        Err("Volume control needs wpctl (PipeWire) or pactl (PulseAudio), and neither is installed."
            .to_string())
    }
}

fn exec(runner: &dyn Runner, program: &str, args: &[&str]) -> Result<String, String> {
    let output = runner.run(program, args)?;
    if output.code != 0 {
        let detail = output.stderr.trim();
        return Err(format!(
            "{program} failed{}",
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        ));
    }
    Ok(output.stdout)
}

fn read(runner: &dyn Runner, backend: Backend) -> Result<Level, String> {
    match backend {
        Backend::Wpctl => {
            let out = exec(runner, "wpctl", &["get-volume", "@DEFAULT_AUDIO_SINK@"])?;
            parse_wpctl(&out)
        }
        Backend::Pactl => {
            let volume = exec(runner, "pactl", &["get-sink-volume", "@DEFAULT_SINK@"])?;
            let mute = exec(runner, "pactl", &["get-sink-mute", "@DEFAULT_SINK@"])?;
            Ok(Level {
                percent: parse_pactl_volume(&volume)?,
                muted: parse_pactl_mute(&mute)?,
            })
        }
    }
}

fn set_level(runner: &dyn Runner, backend: Backend, percent: u32) -> Result<(), String> {
    match backend {
        Backend::Wpctl => {
            let value = format!("{:.2}", percent as f64 / 100.0);
            exec(
                runner,
                "wpctl",
                &["set-volume", "@DEFAULT_AUDIO_SINK@", &value],
            )?;
        }
        Backend::Pactl => {
            let value = format!("{percent}%");
            exec(
                runner,
                "pactl",
                &["set-sink-volume", "@DEFAULT_SINK@", &value],
            )?;
        }
    }
    Ok(())
}

fn set_mute(runner: &dyn Runner, backend: Backend, value: &str) -> Result<(), String> {
    match backend {
        Backend::Wpctl => exec(
            runner,
            "wpctl",
            &["set-mute", "@DEFAULT_AUDIO_SINK@", value],
        ),
        Backend::Pactl => exec(runner, "pactl", &["set-sink-mute", "@DEFAULT_SINK@", value]),
    }
    .map(|_| ())
}

fn parse_wpctl(output: &str) -> Result<Level, String> {
    let line = output.lines().next().unwrap_or("").trim();
    let rest = line
        .strip_prefix("Volume:")
        .ok_or_else(|| format!("unexpected wpctl output: {line}"))?;
    let amount = rest
        .split_whitespace()
        .next()
        .and_then(|v| v.parse::<f64>().ok())
        .ok_or_else(|| format!("unexpected wpctl output: {line}"))?;
    Ok(Level {
        percent: (amount * 100.0).round().max(0.0) as u32,
        muted: line.contains("[MUTED]"),
    })
}

fn parse_pactl_volume(output: &str) -> Result<u32, String> {
    output
        .split('/')
        .map(str::trim)
        .find_map(|part| part.strip_suffix('%').and_then(|n| n.trim().parse().ok()))
        .ok_or_else(|| format!("unexpected pactl output: {}", output.trim()))
}

fn parse_pactl_mute(output: &str) -> Result<bool, String> {
    match output.trim().strip_prefix("Mute:").map(str::trim) {
        Some("yes") => Ok(true),
        Some("no") => Ok(false),
        _ => Err(format!("unexpected pactl output: {}", output.trim())),
    }
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;

    fn call(fakes: &Fakes, value: Value) -> Outcome {
        run(&fakes.env(), value.as_object().unwrap())
    }

    fn wpctl(get: &str) -> Fakes {
        let fakes = Fakes {
            runner: super::super::env::fake::FakeRunner::with_tools(&["wpctl", "pactl"]),
            ..Fakes::default()
        };
        fakes
            .runner
            .reply("wpctl get-volume @DEFAULT_AUDIO_SINK@", 0, get);
        fakes
    }

    #[test]
    fn parses_wpctl_output() {
        assert_eq!(
            parse_wpctl("Volume: 0.45\n").unwrap(),
            Level {
                percent: 45,
                muted: false
            }
        );
        assert_eq!(
            parse_wpctl("Volume: 1.00 [MUTED]").unwrap(),
            Level {
                percent: 100,
                muted: true
            }
        );
        assert!(parse_wpctl("nope").is_err());
    }

    #[test]
    fn parses_pactl_output() {
        let line =
            "Volume: front-left: 29491 /  45% / -20.94 dB,   front-right: 29491 /  45% / -20.94 dB";
        assert_eq!(parse_pactl_volume(line).unwrap(), 45);
        assert!(parse_pactl_volume("garbage").is_err());
        assert!(parse_pactl_mute("Mute: yes\n").unwrap());
        assert!(!parse_pactl_mute("Mute: no").unwrap());
        assert!(parse_pactl_mute("x").is_err());
    }

    #[test]
    fn get_reports_level_and_mute() {
        let out = call(&wpctl("Volume: 0.30 [MUTED]"), json!({"action": "get"}));
        assert_eq!(out.data.unwrap(), json!({"level": 30, "muted": true}));
    }

    #[test]
    fn set_builds_the_command_and_rereads() {
        let f = wpctl("Volume: 0.30");
        let out = call(&f, json!({"action": "set", "level": 55}));
        assert!(out.success);
        assert!(f
            .runner
            .calls()
            .contains(&"wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.55".to_string()));
    }

    #[test]
    fn set_rejects_out_of_range_and_missing_level() {
        let f = wpctl("Volume: 0.30");
        assert!(call(&f, json!({"action": "set", "level": 140}))
            .error
            .unwrap()
            .contains("between 0 and 100"));
        assert!(call(&f, json!({"action": "set"}))
            .error
            .unwrap()
            .contains("needs level"));
        assert!(!f.runner.calls().iter().any(|c| c.contains("set-volume")));
    }

    #[test]
    fn change_clamps_to_the_range() {
        let f = wpctl("Volume: 0.95");
        call(&f, json!({"action": "change", "delta": 20}));
        assert!(f
            .runner
            .calls()
            .contains(&"wpctl set-volume @DEFAULT_AUDIO_SINK@ 1.00".to_string()));
        let low = wpctl("Volume: 0.05");
        call(&low, json!({"action": "change", "delta": -20}));
        assert!(low
            .runner
            .calls()
            .contains(&"wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.00".to_string()));
    }

    #[test]
    fn mute_actions_map_to_values() {
        for (action, value) in [("mute", "1"), ("unmute", "0"), ("toggle_mute", "toggle")] {
            let f = wpctl("Volume: 0.30");
            assert!(call(&f, json!({"action": action})).success);
            assert!(f
                .runner
                .calls()
                .contains(&format!("wpctl set-mute @DEFAULT_AUDIO_SINK@ {value}")));
        }
    }

    #[test]
    fn falls_back_to_pactl() {
        let f = Fakes {
            runner: super::super::env::fake::FakeRunner::with_tools(&["pactl"]),
            ..Fakes::default()
        };
        f.runner.reply(
            "pactl get-sink-volume @DEFAULT_SINK@",
            0,
            "Volume: front-left: 1 / 80% / -5 dB",
        );
        f.runner
            .reply("pactl get-sink-mute @DEFAULT_SINK@", 0, "Mute: no");
        f.runner
            .reply("pactl set-sink-volume @DEFAULT_SINK@ 20%", 0, "");
        let out = call(&f, json!({"action": "set", "level": 20}));
        assert!(out.success);
        assert_eq!(out.data.unwrap()["level"], 80);
        assert!(f
            .runner
            .calls()
            .contains(&"pactl set-sink-volume @DEFAULT_SINK@ 20%".to_string()));
    }

    #[test]
    fn missing_tools_and_failures_are_explained() {
        let none = call(&Fakes::default(), json!({"action": "get"}));
        assert!(none.error.unwrap().contains("wpctl"));
        let f = Fakes {
            runner: super::super::env::fake::FakeRunner::with_tools(&["wpctl"]),
            ..Fakes::default()
        };
        f.runner
            .reply("wpctl get-volume @DEFAULT_AUDIO_SINK@", 1, "");
        assert!(call(&f, json!({"action": "get"}))
            .error
            .unwrap()
            .contains("wpctl failed"));
    }
}
