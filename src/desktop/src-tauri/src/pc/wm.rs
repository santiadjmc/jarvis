use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::env::Env;
use super::{action, text, Outcome, Params};

const ACTIONS: [&str; 7] = [
    "list", "active", "focus", "minimize", "maximize", "restore", "close",
];

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Window {
    pub id: String,
    pub title: String,
    pub app: String,
    pub pid: i64,
    pub monitor: Option<String>,
    pub geometry: Rect,
    pub focused: bool,
    pub active: bool,
    pub minimized: bool,
    pub fullscreen: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Monitor {
    pub index: usize,
    pub name: String,
    pub geometry: Rect,
    pub scale: f64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    pub windows: Vec<Window>,
    pub monitors: Vec<Monitor>,
}

impl Snapshot {
    pub fn focused(&self) -> Option<&Window> {
        self.windows.iter().find(|w| w.focused)
    }
}

const SCRIPT: &str = r#"
const selector = __SELECTOR__;
const action = __ACTION__;
const all = (typeof workspace.windowList === "function" ? workspace.windowList() : workspace.clientList()).filter(function (w) { return w.normalWindow; });
function key(value) { return String(value).replace(/[{}]/g, "").toLowerCase(); }
const outputs = (typeof workspace.screens !== "undefined" && workspace.screens) ? Array.prototype.slice.call(workspace.screens) : [];
function monitors() {
  return outputs.map(function (o, i) {
    const g = o.geometry;
    return { index: i, name: String(o.name), geometry: { x: g.x, y: g.y, width: g.width, height: g.height }, scale: Number(o.devicePixelRatio || 1) };
  });
}
function describe(w) {
  const g = w.frameGeometry;
  return {
    id: key(w.internalId),
    title: String(w.caption),
    app: String(w.resourceClass),
    minimized: !!w.minimized,
    active: !!w.active,
    focused: !!w.active,
    fullscreen: !!w.fullScreen,
    pid: Number(w.pid),
    monitor: w.output ? String(w.output.name) : null,
    geometry: g ? { x: g.x, y: g.y, width: g.width, height: g.height } : { x: 0, y: 0, width: 0, height: 0 }
  };
}
function pick() {
  if (selector.id) {
    const id = key(selector.id);
    return all.filter(function (w) { return key(w.internalId) === id; });
  }
  const q = String(selector.title).toLowerCase();
  const exact = all.filter(function (w) { return String(w.caption).toLowerCase() === q || String(w.resourceClass).toLowerCase() === q; });
  if (exact.length > 0) { return exact; }
  return all.filter(function (w) { return String(w.caption).toLowerCase().indexOf(q) >= 0 || String(w.resourceClass).toLowerCase().indexOf(q) >= 0; });
}
if (action === "list" || action === "active") {
  report(JSON.stringify({ ok: true, windows: all.map(describe), monitors: monitors() }));
} else {
  const found = pick();
  if (found.length !== 1) {
    report(JSON.stringify({ ok: false, matches: found.map(describe) }));
  } else {
    const w = found[0];
    if (action === "focus") {
      w.minimized = false;
      if (typeof workspace.activeWindow !== "undefined") { workspace.activeWindow = w; } else { workspace.activeClient = w; }
    } else if (action === "minimize") {
      w.minimized = true;
    } else if (action === "maximize") {
      w.minimized = false;
      w.setMaximize(true, true);
    } else if (action === "restore") {
      w.setMaximize(false, false);
      w.minimized = false;
    } else if (action === "close") {
      w.closeWindow();
    }
    report(JSON.stringify({ ok: true, window: describe(w) }));
  }
}
"#;

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    run_inner(env, params).into()
}

#[derive(Debug, PartialEq)]
enum Selector {
    Id(String),
    Title(String),
    None,
}

fn run_inner(env: &Env<'_>, params: &Params) -> Result<Value, String> {
    let action = action(params, &ACTIONS)?;
    let selector = match (text(params, "id"), text(params, "title")) {
        (Some(id), _) => Selector::Id(id),
        (None, Some(title)) => Selector::Title(title),
        (None, None) => Selector::None,
    };
    if !matches!(action.as_str(), "list" | "active") && selector == Selector::None {
        return Err(format!(
            "{action} needs a window id or title, use list first"
        ));
    }
    if matches!(action.as_str(), "list" | "active") {
        let snapshot = snapshot(env)?;
        return Ok(read_result(&action, &snapshot));
    }
    if !env.bus.kwin_present() {
        return Err(
            "Changing windows needs KDE Plasma (KWin), and this desktop is not running it."
                .to_string(),
        );
    }
    let payload = env.bus.kwin_run(&build_script(&action, &selector))?;
    interpret(&action, &selector, &payload)
}

fn read_result(action: &str, snapshot: &Snapshot) -> Value {
    if action == "active" {
        return json!({ "window": snapshot.focused(), "untrusted": true });
    }
    json!({ "windows": snapshot.windows, "monitors": snapshot.monitors, "untrusted": true })
}

pub fn snapshot(env: &Env<'_>) -> Result<Snapshot, String> {
    if env.bus.kwin_present() {
        let payload = env.bus.kwin_run(&build_script("list", &Selector::None))?;
        return parse_kwin(&payload);
    }
    if env.runner.exists("wmctrl") {
        return x11_snapshot(env);
    }
    Err(
        "Listing windows needs KDE Plasma (KWin) or an X11 desktop with wmctrl installed."
            .to_string(),
    )
}

fn parse_kwin(payload: &str) -> Result<Snapshot, String> {
    let reply: Value = serde_json::from_str(payload)
        .map_err(|_| "KWin returned an answer that could not be read".to_string())?;
    let windows = reply.get("windows").cloned().unwrap_or_else(|| json!([]));
    let monitors = reply.get("monitors").cloned().unwrap_or_else(|| json!([]));
    Ok(Snapshot {
        windows: serde_json::from_value(windows)
            .map_err(|_| "KWin returned windows that could not be read".to_string())?,
        monitors: serde_json::from_value(monitors).unwrap_or_default(),
    })
}

fn x11_snapshot(env: &Env<'_>) -> Result<Snapshot, String> {
    let listing = env
        .runner
        .run("wmctrl", &["-lGpx"])
        .map_err(|error| format!("wmctrl failed: {error}"))?;
    if listing.code != 0 {
        return Err(format!("wmctrl failed: {}", listing.stderr.trim()));
    }
    let mut windows = parse_wmctrl(&listing.stdout);
    if env.runner.exists("xdotool") {
        if let Ok(active) = env.runner.run("xdotool", &["getactivewindow"]) {
            if let Ok(number) = active.stdout.trim().parse::<u64>() {
                let wanted = format!("0x{number:08x}");
                for window in &mut windows {
                    window.focused = window.id == wanted;
                    window.active = window.focused;
                }
            }
        }
    }
    Ok(Snapshot {
        windows,
        monitors: Vec::new(),
    })
}

fn parse_wmctrl(listing: &str) -> Vec<Window> {
    listing
        .lines()
        .filter_map(|line| {
            let tokens: Vec<&str> = line.split_whitespace().collect();
            if tokens.len() < 9 {
                return None;
            }
            let (id, desktop) = (tokens[0], tokens[1]);
            let pid = tokens[2].parse::<i64>().ok()?;
            let number = |i: usize| tokens[i].parse::<f64>().ok();
            let (x, y, width, height) = (number(3)?, number(4)?, number(5)?, number(6)?);
            let class = tokens[7];
            let title = tokens[9..].join(" ");
            if desktop == "-1" || !id.starts_with("0x") {
                return None;
            }
            Some(Window {
                id: id.to_lowercase(),
                title,
                app: class.rsplit('.').next().unwrap_or(class).to_string(),
                pid,
                geometry: Rect {
                    x,
                    y,
                    width,
                    height,
                },
                ..Window::default()
            })
        })
        .collect()
}

fn build_script(action: &str, selector: &Selector) -> String {
    let selector = match selector {
        Selector::Id(id) => json!({ "id": id }),
        Selector::Title(title) => json!({ "title": title }),
        Selector::None => json!({}),
    };
    SCRIPT
        .replace("__SELECTOR__", &selector.to_string())
        .replace("__ACTION__", &json!(action).to_string())
}

fn interpret(action: &str, selector: &Selector, payload: &str) -> Result<Value, String> {
    let reply: Value = serde_json::from_str(payload)
        .map_err(|_| "KWin returned an answer that could not be read".to_string())?;
    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        let window = reply.get("window").cloned().unwrap_or(Value::Null);
        return Ok(json!({ "action": action, "window": window, "untrusted": true }));
    }
    let matches = reply
        .get("matches")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let label = match selector {
        Selector::Id(id) => format!("id {id}"),
        Selector::Title(title) => format!("'{title}'"),
        Selector::None => "that".to_string(),
    };
    match matches.len() {
        0 => Err(format!(
            "No window matches {label}. Use list to see what is open."
        )),
        n => {
            let listing: Vec<String> = matches
                .iter()
                .map(|m| {
                    format!(
                        "[{}] {} ({})",
                        m["id"].as_str().unwrap_or("?"),
                        m["title"].as_str().unwrap_or(""),
                        m["app"].as_str().unwrap_or("")
                    )
                })
                .collect();
            Err(format!(
                "{label} matches {n} windows: {}. Pass the id of one of them.",
                listing.join("; ")
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;

    fn call(fakes: &Fakes, value: Value) -> Outcome {
        run(&fakes.env(), value.as_object().unwrap())
    }

    fn with_reply(reply: Value) -> Fakes {
        let mut fakes = Fakes::default();
        fakes.bus.kwin_reply = Ok(reply.to_string());
        fakes
    }

    #[test]
    fn list_needs_no_selector() {
        let fakes =
            with_reply(json!({"ok": true, "windows": [{"id": "a", "title": "T", "app": "x"}]}));
        let out = call(&fakes, json!({"action": "list"}));
        assert_eq!(out.data.unwrap()["windows"][0]["title"], "T");
        let script = fakes.bus.scripts.lock().unwrap()[0].clone();
        assert!(script.contains(r#"const action = "list";"#));
        assert!(script.contains("const selector = {};"));
    }

    #[test]
    fn actions_embed_the_selector_as_a_json_literal() {
        let fakes = with_reply(json!({"ok": true, "window": {"id": "a", "title": "Kate"}}));
        let nasty = "\"; evil(); //";
        let out = call(&fakes, json!({"action": "close", "title": nasty}));
        assert!(out.success);
        let script = fakes.bus.scripts.lock().unwrap()[0].clone();
        assert!(script.contains(r#"const action = "close";"#));
        assert!(script.contains(r#"{"title":"\"; evil(); //"}"#));
        assert!(!script.contains("__SELECTOR__"));
        assert!(!script.contains("__ACTION__"));
    }

    #[test]
    fn id_wins_over_title() {
        let fakes = with_reply(json!({"ok": true, "window": {}}));
        call(
            &fakes,
            json!({"action": "focus", "id": "abc", "title": "x"}),
        );
        let script = fakes.bus.scripts.lock().unwrap()[0].clone();
        assert!(script.contains(r#"const selector = {"id":"abc"};"#));
    }

    #[test]
    fn acting_without_a_target_is_refused() {
        let fakes = Fakes::default();
        let out = call(&fakes, json!({"action": "minimize"}));
        assert!(out.error.unwrap().contains("needs a window id or title"));
        assert!(fakes.bus.scripts.lock().unwrap().is_empty());
    }

    #[test]
    fn non_kde_is_a_clear_message() {
        let mut fakes = Fakes::default();
        fakes.bus.kwin = false;
        let out = call(&fakes, json!({"action": "list"}));
        assert!(out.error.unwrap().contains("KDE Plasma"));
        assert!(fakes.bus.scripts.lock().unwrap().is_empty());
    }

    #[test]
    fn no_match_and_ambiguous_matches_are_reported() {
        let none = with_reply(json!({"ok": false, "matches": []}));
        assert!(call(&none, json!({"action": "focus", "title": "zzz"}))
            .error
            .unwrap()
            .contains("No window matches 'zzz'"));
        let many = with_reply(json!({"ok": false, "matches": [
            {"id": "1", "title": "Doc one", "app": "kate"},
            {"id": "2", "title": "Doc two", "app": "kate"}
        ]}));
        let error = call(&many, json!({"action": "close", "title": "doc"}))
            .error
            .unwrap();
        assert!(error.contains("matches 2 windows"));
        assert!(error.contains("[1] Doc one (kate)"));
        assert!(error.contains("[2] Doc two (kate)"));
    }

    fn kwin_listing() -> Fakes {
        with_reply(json!({"ok": true,
            "windows": [
                {"id": "a", "title": "Notes", "app": "kate", "pid": 11, "monitor": "DP-1",
                 "geometry": {"x": 10.0, "y": 20.0, "width": 800.0, "height": 600.0},
                 "focused": false, "active": false, "minimized": false},
                {"id": "b", "title": "Vault", "app": "org.keepassxc.KeePassXC", "pid": 12, "monitor": "DP-1",
                 "geometry": {"x": 100.0, "y": 50.0, "width": 400.0, "height": 300.0},
                 "focused": true, "active": true, "minimized": false}
            ],
            "monitors": [{"index": 0, "name": "DP-1", "geometry": {"x": 0.0, "y": 0.0, "width": 1920.0, "height": 1080.0}, "scale": 1.0}]
        }))
    }

    #[test]
    fn list_reports_geometry_monitor_focus_and_marks_the_titles_untrusted() {
        let out = call(&kwin_listing(), json!({"action": "list"}));
        let data = out.data.unwrap();
        assert_eq!(data["untrusted"], true);
        assert_eq!(data["windows"][1]["focused"], true);
        assert_eq!(data["windows"][0]["geometry"]["width"], 800.0);
        assert_eq!(data["windows"][0]["monitor"], "DP-1");
        assert_eq!(data["windows"][0]["pid"], 11);
        assert_eq!(data["monitors"][0]["name"], "DP-1");
    }

    #[test]
    fn active_returns_the_focused_window_or_null() {
        let data = call(&kwin_listing(), json!({"action": "active"}))
            .data
            .unwrap();
        assert_eq!(data["window"]["id"], "b");
        assert_eq!(data["untrusted"], true);
        let none =
            with_reply(json!({"ok": true, "windows": [{"id": "a", "title": "T", "app": "x"}]}));
        let data = call(&none, json!({"action": "active"})).data.unwrap();
        assert!(data["window"].is_null());
    }

    #[test]
    fn x11_falls_back_to_wmctrl_and_xdotool() {
        let mut fakes = Fakes::default();
        fakes.bus.kwin = false;
        fakes.runner = super::super::env::fake::FakeRunner::with_tools(&["wmctrl", "xdotool"]);
        fakes.runner.reply(
            "wmctrl -lGpx",
            0,
            "0x04200007  0 4242 100  200  800  600  navigator.firefox  host Some page - Firefox\n0x04400003 -1 99 0 0 1920 30 panel.plasmashell host Panel\n",
        );
        fakes
            .runner
            .reply("xdotool getactivewindow", 0, "69206023\n");
        let data = call(&fakes, json!({"action": "list"})).data.unwrap();
        let windows = data["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["title"], "Some page - Firefox");
        assert_eq!(windows[0]["app"], "firefox");
        assert_eq!(windows[0]["pid"], 4242);
        assert_eq!(windows[0]["geometry"]["x"], 100.0);
        assert_eq!(windows[0]["focused"], true);
        let active = call(&fakes, json!({"action": "active"})).data.unwrap();
        assert_eq!(active["window"]["id"], "0x04200007");
    }

    #[test]
    fn changing_windows_needs_kwin_even_when_listing_works() {
        let mut fakes = Fakes::default();
        fakes.bus.kwin = false;
        fakes.runner = super::super::env::fake::FakeRunner::with_tools(&["wmctrl"]);
        let out = call(&fakes, json!({"action": "close", "title": "x"}));
        assert!(out
            .error
            .unwrap()
            .contains("Changing windows needs KDE Plasma"));
    }

    #[test]
    fn script_errors_and_garbage_are_surfaced() {
        let mut fakes = Fakes::default();
        fakes.bus.kwin_reply = Err("KWin did not answer in time".to_string());
        assert!(call(&fakes, json!({"action": "list"}))
            .error
            .unwrap()
            .contains("did not answer"));
        fakes.bus.kwin_reply = Ok("not json".to_string());
        assert!(call(&fakes, json!({"action": "list"}))
            .error
            .unwrap()
            .contains("could not be read"));
    }
}
