use serde_json::{json, Value};

use super::env::Env;
use super::{action, text, Outcome, Params};

const ACTIONS: [&str; 6] = ["list", "focus", "minimize", "maximize", "restore", "close"];

const SCRIPT: &str = r#"
const selector = __SELECTOR__;
const action = __ACTION__;
const all = (typeof workspace.windowList === "function" ? workspace.windowList() : workspace.clientList()).filter(function (w) { return w.normalWindow; });
function key(value) { return String(value).replace(/[{}]/g, "").toLowerCase(); }
function describe(w) {
  return {
    id: key(w.internalId),
    title: String(w.caption),
    app: String(w.resourceClass),
    minimized: !!w.minimized,
    active: !!w.active,
    fullscreen: !!w.fullScreen,
    pid: Number(w.pid)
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
if (action === "list") {
  report(JSON.stringify({ ok: true, windows: all.map(describe) }));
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
    if action != "list" && selector == Selector::None {
        return Err(format!(
            "{action} needs a window id or title, use list first"
        ));
    }
    if !env.bus.kwin_present() {
        return Err(
            "Window control needs KDE Plasma (KWin), and this desktop is not running it."
                .to_string(),
        );
    }
    let payload = env.bus.kwin_run(&build_script(&action, &selector))?;
    interpret(&action, &selector, &payload)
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
    if action == "list" {
        let windows = reply.get("windows").cloned().unwrap_or_else(|| json!([]));
        return Ok(json!({ "windows": windows }));
    }
    if reply.get("ok").and_then(Value::as_bool) == Some(true) {
        let window = reply.get("window").cloned().unwrap_or(Value::Null);
        return Ok(json!({ "action": action, "window": window }));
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
