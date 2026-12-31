use std::fs;
use std::path::PathBuf;

use super::super::env::Env;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Session {
    Wayland,
    X11,
}

impl Session {
    pub fn detect() -> Self {
        let kind = std::env::var("XDG_SESSION_TYPE").unwrap_or_default();
        if kind.eq_ignore_ascii_case("wayland") || std::env::var_os("WAYLAND_DISPLAY").is_some() {
            Session::Wayland
        } else {
            Session::X11
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    Spectacle,
    Grim,
    GnomeScreenshot,
    Maim,
    Scrot,
    Import,
    Portal,
}

impl Method {
    fn label(self) -> &'static str {
        match self {
            Method::Spectacle => "spectacle",
            Method::Grim => "grim",
            Method::GnomeScreenshot => "gnome-screenshot",
            Method::Maim => "maim",
            Method::Scrot => "scrot",
            Method::Import => "import",
            Method::Portal => "the screenshot portal",
        }
    }

    fn program(self) -> Option<&'static str> {
        match self {
            Method::Spectacle => Some("spectacle"),
            Method::Grim => Some("grim"),
            Method::GnomeScreenshot => Some("gnome-screenshot"),
            Method::Maim => Some("maim"),
            Method::Scrot => Some("scrot"),
            Method::Import => Some("import"),
            Method::Portal => None,
        }
    }

    fn args(self, path: &str) -> Vec<String> {
        let list: Vec<&str> = match self {
            Method::Spectacle => vec!["-b", "-n", "-f", "-o", path],
            Method::Grim => vec![path],
            Method::GnomeScreenshot => vec!["-f", path],
            Method::Maim => vec![path],
            Method::Scrot => vec!["-o", path],
            Method::Import => vec!["-window", "root", path],
            Method::Portal => Vec::new(),
        };
        list.into_iter().map(str::to_string).collect()
    }
}

fn order(session: Session) -> Vec<Method> {
    match session {
        Session::Wayland => vec![
            Method::Spectacle,
            Method::Grim,
            Method::GnomeScreenshot,
            Method::Portal,
        ],
        Session::X11 => vec![
            Method::Spectacle,
            Method::Maim,
            Method::Scrot,
            Method::Import,
            Method::GnomeScreenshot,
            Method::Portal,
        ],
    }
}

pub fn available(env: &Env<'_>, session: Session) -> Vec<&'static str> {
    order(session)
        .into_iter()
        .filter(|m| m.program().is_none_or(|p| env.runner.exists(p)))
        .map(Method::label)
        .collect()
}

fn scratch_path() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    base.join(format!(
        "jarvis-shot-{}-{}.png",
        std::process::id(),
        fastrand::u32(..)
    ))
}

pub struct Grab {
    pub bytes: Vec<u8>,
    pub method: &'static str,
}

pub fn grab(env: &Env<'_>, session: Session) -> Result<Grab, String> {
    let mut failures: Vec<String> = Vec::new();
    for method in order(session) {
        if let Some(program) = method.program() {
            if !env.runner.exists(program) {
                continue;
            }
            let path = scratch_path();
            let text = path.to_string_lossy().to_string();
            let args = method.args(&text);
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let ran = env.runner.run(program, &refs);
            let bytes = fs::read(&path).ok().filter(|b| !b.is_empty());
            let _ = fs::remove_file(&path);
            match (ran, bytes) {
                (Ok(out), Some(bytes)) if out.code == 0 => {
                    return Ok(Grab {
                        bytes,
                        method: method.label(),
                    })
                }
                (Ok(out), _) => failures.push(format!(
                    "{} exited with {}{}",
                    method.label(),
                    out.code,
                    detail(&out.stderr)
                )),
                (Err(error), _) => failures.push(format!("{}: {error}", method.label())),
            }
        } else {
            match env.bus.portal_screenshot() {
                Ok(bytes) if !bytes.is_empty() => {
                    return Ok(Grab {
                        bytes,
                        method: method.label(),
                    })
                }
                Ok(_) => failures.push("the portal returned an empty file".to_string()),
                Err(error) => failures.push(format!("{}: {error}", method.label())),
            }
        }
    }
    Err(format!(
        "No screenshot method worked ({}). On KDE Plasma install spectacle, on wlroots compositors grim, on X11 maim or scrot, or allow screenshots in the desktop portal.",
        failures.join("; ")
    ))
}

fn detail(stderr: &str) -> String {
    let line = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    if line.is_empty() {
        String::new()
    } else {
        format!(" ({})", line.trim().chars().take(120).collect::<String>())
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::env::fake::Fakes;
    use super::*;

    #[test]
    fn wayland_prefers_spectacle_then_grim_then_the_portal() {
        assert_eq!(
            order(Session::Wayland),
            vec![
                Method::Spectacle,
                Method::Grim,
                Method::GnomeScreenshot,
                Method::Portal
            ]
        );
        assert_eq!(order(Session::X11).last(), Some(&Method::Portal));
        assert!(order(Session::X11).contains(&Method::Maim));
    }

    #[test]
    fn arguments_put_the_output_path_last_and_never_run_a_shell() {
        let args = Method::Spectacle.args("/run/x.png");
        assert_eq!(args, vec!["-b", "-n", "-f", "-o", "/run/x.png"]);
        assert_eq!(
            Method::Import.args("/p.png"),
            vec!["-window", "root", "/p.png"]
        );
    }

    #[test]
    fn nothing_installed_and_no_portal_gives_one_actionable_error() {
        let fakes = Fakes::default();
        let error = grab(&fakes.env(), Session::Wayland).err().unwrap();
        assert!(error.contains("No screenshot method worked"));
        assert!(error.contains("the screenshot portal"));
        assert!(error.contains("spectacle"));
    }

    #[test]
    fn the_portal_is_the_last_resort() {
        let mut fakes = Fakes::default();
        fakes.bus.portal = Ok(vec![1, 2, 3]);
        let got = grab(&fakes.env(), Session::Wayland).unwrap();
        assert_eq!(
            (got.bytes, got.method),
            (vec![1, 2, 3], "the screenshot portal")
        );
    }

    #[test]
    fn a_tool_that_exits_without_writing_a_file_falls_through() {
        let mut fakes = Fakes {
            runner: super::super::super::env::fake::FakeRunner::with_tools(&["spectacle"]),
            ..Fakes::default()
        };
        fakes.bus.portal = Ok(vec![9]);
        let got = grab(&fakes.env(), Session::Wayland).unwrap();
        assert_eq!(got.method, "the screenshot portal");
        assert!(fakes.runner.calls()[0].starts_with("spectacle -b -n -f -o "));
    }

    #[test]
    fn a_tool_that_writes_the_file_wins_and_the_file_is_removed() {
        let fakes = Fakes {
            runner: super::super::super::env::fake::FakeRunner::with_tools(&["grim"]),
            ..Fakes::default()
        };
        *fakes.runner.writes.lock().unwrap() = Some(vec![7, 7, 7]);
        let got = grab(&fakes.env(), Session::Wayland).unwrap();
        assert_eq!((got.bytes, got.method), (vec![7, 7, 7], "grim"));
        let path = fakes.runner.calls()[0]
            .strip_prefix("grim ")
            .unwrap()
            .to_string();
        assert!(!std::path::Path::new(&path).exists());
    }
}
