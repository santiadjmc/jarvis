use serde_json::{json, Value};

use super::env::Env;
use super::{action, Outcome, Params};

const MAX_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Backend {
    Klipper,
    Wayland,
    Xclip,
    Xsel,
}

impl Backend {
    fn name(self) -> &'static str {
        match self {
            Backend::Klipper => "klipper",
            Backend::Wayland => "wl-clipboard",
            Backend::Xclip => "xclip",
            Backend::Xsel => "xsel",
        }
    }
}

fn detect(env: &Env<'_>, wayland: bool, x11: bool) -> Option<Backend> {
    if env.bus.klipper_present() {
        return Some(Backend::Klipper);
    }
    if wayland && env.runner.exists("wl-paste") && env.runner.exists("wl-copy") {
        return Some(Backend::Wayland);
    }
    if x11 && env.runner.exists("xclip") {
        return Some(Backend::Xclip);
    }
    if x11 && env.runner.exists("xsel") {
        return Some(Backend::Xsel);
    }
    None
}

fn session() -> (bool, bool) {
    let set = |name: &str| std::env::var_os(name).is_some_and(|v| !v.is_empty());
    (set("WAYLAND_DISPLAY"), set("DISPLAY"))
}

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    let act = match action(params, &["read", "write", "clear", "status"]) {
        Ok(a) => a,
        Err(e) => return Outcome::fail(e),
    };
    let (wayland, x11) = session();
    run_with(env, params, &act, wayland, x11)
}

fn run_with(env: &Env<'_>, params: &Params, act: &str, wayland: bool, x11: bool) -> Outcome {
    let backend = detect(env, wayland, x11);
    if act == "status" {
        return Outcome::ok(
            json!({"available": backend.is_some(), "backend": backend.map(Backend::name)}),
        );
    }
    let Some(backend) = backend else {
        return Outcome::fail(
            "No clipboard access: Klipper, wl-clipboard (wl-copy, wl-paste), xclip or xsel is needed",
        );
    };
    match act {
        "read" => read(env, backend).into(),
        "write" => match params.get("text").and_then(Value::as_str) {
            Some(value) => write(env, backend, value).into(),
            None => Outcome::fail("text is required"),
        },
        _ => write(env, backend, "").into(),
    }
}

fn read(env: &Env<'_>, backend: Backend) -> Result<Value, String> {
    let content = match backend {
        Backend::Klipper => env.bus.klipper_get()?,
        Backend::Wayland => {
            let out = env.runner.run("wl-paste", &["--no-newline"])?;
            if out.code != 0 {
                if out.stderr.contains("Nothing is copied") {
                    String::new()
                } else {
                    return Err(format!("wl-paste failed: {}", out.stderr.trim()));
                }
            } else {
                out.stdout
            }
        }
        Backend::Xclip => {
            let out = env
                .runner
                .run("xclip", &["-selection", "clipboard", "-o"])?;
            if out.code == 0 {
                out.stdout
            } else {
                String::new()
            }
        }
        Backend::Xsel => env.runner.run("xsel", &["--clipboard", "--output"])?.stdout,
    };
    let chars = content.chars().count();
    let mut shown = content;
    let truncated = shown.len() > MAX_BYTES;
    if truncated {
        let mut end = MAX_BYTES;
        while !shown.is_char_boundary(end) {
            end -= 1;
        }
        shown.truncate(end);
    }
    Ok(json!({
        "backend": backend.name(),
        "text": shown,
        "chars": chars,
        "truncated": truncated,
        "untrusted": true,
    }))
}

fn write(env: &Env<'_>, backend: Backend, content: &str) -> Result<Value, String> {
    if content.len() > MAX_BYTES {
        return Err(format!("text is larger than {MAX_BYTES} bytes"));
    }
    match backend {
        Backend::Klipper => env.bus.klipper_set(content)?,
        Backend::Wayland => check(env.runner.run_input("wl-copy", &[], content)?, "wl-copy")?,
        Backend::Xclip => check(
            env.runner
                .run_input("xclip", &["-selection", "clipboard", "-i"], content)?,
            "xclip",
        )?,
        Backend::Xsel => check(
            env.runner
                .run_input("xsel", &["--clipboard", "--input"], content)?,
            "xsel",
        )?,
    }
    Ok(json!({"backend": backend.name(), "written": content.chars().count()}))
}

fn check(out: super::env::CmdOutput, program: &str) -> Result<(), String> {
    if out.code == 0 {
        Ok(())
    } else {
        Err(format!("{program} failed: {}", out.stderr.trim()))
    }
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::{FakeRunner, Fakes};
    use super::*;

    fn params(value: Value) -> Params {
        value.as_object().cloned().unwrap()
    }

    fn with(tools: &[&str], klipper: Option<Result<String, String>>) -> Fakes {
        let mut fakes = Fakes {
            runner: FakeRunner::with_tools(tools),
            ..Fakes::default()
        };
        fakes.bus.klipper = klipper;
        fakes
    }

    #[test]
    fn klipper_wins_on_plasma() {
        let fakes = with(&["wl-paste", "wl-copy"], Some(Ok("hi".into())));
        let out = run_with(&fakes.env(), &params(json!({})), "read", true, false);
        let data = out.data.unwrap();
        assert_eq!(data["backend"], "klipper");
        assert_eq!(data["text"], "hi");
        assert_eq!(data["untrusted"], true);
    }

    #[test]
    fn wayland_uses_wl_clipboard() {
        let fakes = with(&["wl-paste", "wl-copy"], None);
        fakes
            .runner
            .reply("wl-paste --no-newline", 0, "from wayland");
        let out = run_with(&fakes.env(), &params(json!({})), "read", true, false);
        assert_eq!(out.data.unwrap()["text"], "from wayland");
        let wrote = run_with(
            &fakes.env(),
            &params(json!({"text": "abc"})),
            "write",
            true,
            false,
        );
        assert_eq!(wrote.data.unwrap()["backend"], "wl-clipboard");
        assert_eq!(fakes.runner.inputs.lock().unwrap().clone(), vec!["abc"]);
    }

    #[test]
    fn x11_falls_back_to_xclip_then_xsel() {
        let fakes = with(&["xclip"], None);
        let out = run_with(
            &fakes.env(),
            &params(json!({"text": "x"})),
            "write",
            false,
            true,
        );
        assert_eq!(out.data.unwrap()["backend"], "xclip");
        let fakes = with(&["xsel"], None);
        let status = run_with(&fakes.env(), &params(json!({})), "status", false, true);
        assert_eq!(status.data.unwrap()["backend"], "xsel");
    }

    #[test]
    fn no_backend_is_a_clear_error() {
        let fakes = with(&[], None);
        let out = run_with(&fakes.env(), &params(json!({})), "read", false, false);
        assert!(out.error.unwrap().contains("No clipboard access"));
        let status = run_with(&fakes.env(), &params(json!({})), "status", false, false);
        assert_eq!(status.data.unwrap()["available"], false);
    }

    #[test]
    fn large_text_is_capped_on_read_and_refused_on_write() {
        let big = "é".repeat(MAX_BYTES);
        let fakes = with(&[], Some(Ok(big.clone())));
        let out = run_with(&fakes.env(), &params(json!({})), "read", false, false);
        let data = out.data.unwrap();
        assert_eq!(data["truncated"], true);
        assert!(data["text"].as_str().unwrap().len() <= MAX_BYTES);
        let write = run_with(
            &fakes.env(),
            &params(json!({"text": big})),
            "write",
            false,
            false,
        );
        assert!(write.error.unwrap().contains("larger"));
    }

    #[test]
    fn clear_writes_an_empty_string() {
        let fakes = with(&[], Some(Ok(String::new())));
        run_with(&fakes.env(), &params(json!({})), "clear", false, false);
        assert_eq!(fakes.bus.klipper_writes.lock().unwrap().clone(), vec![""]);
    }

    #[test]
    fn write_requires_text() {
        let fakes = with(&[], Some(Ok(String::new())));
        let out = run_with(&fakes.env(), &params(json!({})), "write", false, false);
        assert!(out.error.unwrap().contains("text is required"));
    }
}
