use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::env::{Env, Runner};
use super::{text, Outcome, Params};

const MAX_DEPTH: usize = 4;

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub exec: String,
    pub terminal: bool,
    pub path: PathBuf,
    pub aliases: Vec<String>,
    pub comments: Vec<String>,
}

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    run_inner(env, params).into()
}

fn run_inner(env: &Env<'_>, params: &Params) -> Result<Value, String> {
    let app = text(params, "app");
    let url = text(params, "url");
    let path = text(params, "path");
    match (app, url, path) {
        (Some(app), None, None) => open_app(env, &app),
        (None, Some(url), None) => open_url(env.runner, &url),
        (None, None, Some(path)) => open_path(env.runner, &path),
        (None, None, None) => Err("pass one of app, url or path".to_string()),
        _ => Err("pass only one of app, url or path".to_string()),
    }
}

fn open_url(runner: &dyn Runner, raw: &str) -> Result<Value, String> {
    let parsed = url::Url::parse(raw).map_err(|_| format!("'{raw}' is not a valid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err(format!(
            "only http, https and mailto links can be opened, not {}",
            parsed.scheme()
        ));
    }
    runner.spawn("xdg-open", &[parsed.as_str()])?;
    Ok(json!({ "opened": parsed.as_str() }))
}

fn open_path(runner: &dyn Runner, raw: &str) -> Result<Value, String> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err("path must be absolute".to_string());
    }
    if !path.exists() {
        return Err(format!("{raw} does not exist"));
    }
    runner.spawn("xdg-open", &[raw])?;
    Ok(json!({ "opened": raw }))
}

fn open_app(env: &Env<'_>, query: &str) -> Result<Value, String> {
    let entries = load_entries(&env.app_dirs);
    let entry = find(&entries, query)?;
    let mut failures: Vec<String> = Vec::new();
    if env.runner.exists("gtk-launch") {
        match env.runner.run("gtk-launch", &[&entry.id]) {
            Ok(output) if output.code == 0 => return Ok(launched(entry)),
            Ok(output) => failures.push(format!(
                "gtk-launch could not start {}: {}",
                entry.name,
                output.stderr.trim()
            )),
            Err(error) => failures.push(format!(
                "gtk-launch could not start {}: {error}",
                entry.name
            )),
        }
    }
    let file = entry.path.to_string_lossy().to_string();
    if !file.is_empty() {
        if env.runner.exists("gio") {
            match env.runner.run("gio", &["launch", &file]) {
                Ok(output) if output.code == 0 => return Ok(launched(entry)),
                Ok(output) => failures.push(format!("gio launch failed: {}", output.stderr.trim())),
                Err(error) => failures.push(error),
            }
        }
        for client in ["kioclient6", "kioclient5", "kioclient"] {
            if !env.runner.exists(client) {
                continue;
            }
            match env.runner.run(client, &["exec", &file]) {
                Ok(output) if output.code == 0 => return Ok(launched(entry)),
                Ok(output) => {
                    failures.push(format!("{client} exec failed: {}", output.stderr.trim()))
                }
                Err(error) => failures.push(error),
            }
            break;
        }
    }
    if entry.terminal {
        failures.push(format!("{} needs a terminal", entry.name));
    } else {
        let words = exec_words(&entry.exec);
        match words.split_first() {
            Some((program, args)) => {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                match env.runner.spawn(program, &args) {
                    Ok(()) => return Ok(launched(entry)),
                    Err(error) => failures.push(error),
                }
            }
            None => failures.push(format!("{} has no command to run", entry.name)),
        }
    }
    Err(failures.join("; "))
}

fn launched(entry: &Entry) -> Value {
    json!({ "launched": entry.name, "id": entry.id })
}

pub fn default_app_dirs() -> Vec<PathBuf> {
    dirs_from(
        std::env::var("XDG_DATA_HOME").ok(),
        std::env::var("XDG_DATA_DIRS").ok(),
        std::env::var("HOME").ok(),
    )
}

fn dirs_from(
    data_home: Option<String>,
    data_dirs: Option<String>,
    home: Option<String>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    match data_home.filter(|v| !v.is_empty()) {
        Some(dir) => roots.push(PathBuf::from(dir)),
        None => {
            if let Some(home) = home.as_deref().filter(|v| !v.is_empty()) {
                roots.push(PathBuf::from(home).join(".local/share"));
            }
        }
    }
    let system = data_dirs
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".to_string());
    roots.extend(
        system
            .split(':')
            .filter(|d| !d.is_empty())
            .map(PathBuf::from),
    );
    roots.push(PathBuf::from("/var/lib/flatpak/exports/share"));
    if let Some(home) = home.as_deref().filter(|v| !v.is_empty()) {
        roots.push(PathBuf::from(home).join(".local/share/flatpak/exports/share"));
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    for root in roots {
        let dir = root.join("applications");
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

fn push_unique(list: &mut Vec<String>, value: &str) {
    let value = value.trim().to_lowercase();
    if !value.is_empty() && !list.contains(&value) {
        list.push(value);
    }
}

pub fn parse_entry(id: &str, content: &str) -> Option<Entry> {
    let mut in_group = false;
    let mut name = None;
    let mut exec = None;
    let mut kind = None;
    let mut hidden = false;
    let mut terminal = false;
    let mut aliases: Vec<String> = Vec::new();
    let mut comments: Vec<String> = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_group = line == "[Desktop Entry]";
            continue;
        }
        if !in_group {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        let key = key.trim();
        let (base, localized) = match key.split_once('[') {
            Some((base, _)) => (base, true),
            None => (key, false),
        };
        match base {
            "Name" if localized => push_unique(&mut aliases, value),
            "GenericName" => push_unique(&mut aliases, value),
            "Keywords" => {
                for word in value.split(';') {
                    push_unique(&mut aliases, word);
                }
            }
            "Comment" => push_unique(&mut comments, value),
            _ => {}
        }
        if localized {
            continue;
        }
        match key {
            "Name" => name = Some(value.to_string()),
            "Exec" => exec = Some(value.to_string()),
            "Type" => kind = Some(value.to_string()),
            "NoDisplay" | "Hidden" => hidden |= value.eq_ignore_ascii_case("true"),
            "Terminal" => terminal = value.eq_ignore_ascii_case("true"),
            _ => {}
        }
    }
    if hidden || kind.as_deref() != Some("Application") {
        return None;
    }
    Some(Entry {
        id: id.to_string(),
        name: name.filter(|n| !n.is_empty())?,
        exec: exec.filter(|e| !e.is_empty())?,
        terminal,
        path: PathBuf::new(),
        aliases,
        comments,
    })
}

fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    let Ok(read) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = read.flatten().collect();
    items.sort_by_key(|item| item.file_name());
    for item in items {
        let file_name = item.file_name().to_string_lossy().to_string();
        let path = item.path();
        if path.is_dir() {
            if depth < MAX_DEPTH {
                walk(&path, &format!("{prefix}{file_name}-"), depth + 1, out);
            }
        } else if let Some(stem) = file_name.strip_suffix(".desktop") {
            out.push((format!("{prefix}{stem}"), path));
        }
    }
}

pub fn load_entries(dirs: &[PathBuf]) -> Vec<Entry> {
    let mut entries: Vec<Entry> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for dir in dirs {
        let mut files = Vec::new();
        walk(dir, "", 0, &mut files);
        for (id, path) in files {
            if seen.contains(&id) {
                continue;
            }
            seen.push(id.clone());
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            if let Some(mut entry) = parse_entry(&id, &content) {
                entry.path = path;
                entries.push(entry);
            }
        }
    }
    entries
}

pub fn find<'a>(entries: &'a [Entry], query: &str) -> Result<&'a Entry, String> {
    let wanted = query.trim().to_lowercase();
    let wanted = wanted
        .strip_suffix(".desktop")
        .unwrap_or(&wanted)
        .to_string();
    let tiers: [&dyn Fn(&Entry) -> bool; 7] = [
        &|e| e.id.to_lowercase() == wanted,
        &|e| e.name.to_lowercase() == wanted,
        &|e| e.id.to_lowercase().starts_with(&wanted) || e.name.to_lowercase().starts_with(&wanted),
        &|e| e.id.to_lowercase().contains(&wanted) || e.name.to_lowercase().contains(&wanted),
        &|e| e.aliases.contains(&wanted),
        &|e| e.aliases.iter().any(|a| a.contains(&wanted)),
        &|e| e.comments.iter().any(|c| c.contains(&wanted)),
    ];
    for tier in tiers {
        let best = entries
            .iter()
            .filter(|e| tier(e))
            .min_by_key(|e| e.name.len());
        if let Some(entry) = best {
            return Ok(entry);
        }
    }
    Err(format!("No installed app matches '{query}'."))
}

pub fn exec_words(exec: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    let mut chars = exec.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), '\\') => {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            (Some(_), c) => current.push(c),
            (None, '"') | (None, '\'') => {
                quote = Some(c);
                started = true;
            }
            (None, c) if c.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            (None, c) => {
                current.push(c);
                started = true;
            }
        }
    }
    if started {
        words.push(current);
    }
    words
        .into_iter()
        .filter_map(|word| strip_field_codes(&word))
        .collect()
}

fn strip_field_codes(word: &str) -> Option<String> {
    let mut out = String::new();
    let mut chars = word.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        if chars.next() == Some('%') {
            out.push('%');
        }
    }
    (!out.is_empty() || word.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::{FakeRunner, Fakes};
    use super::*;

    const FIREFOX: &str = "[Desktop Entry]\nType=Application\nName=Firefox Web Browser\nName[de]=Firefox\nExec=firefox %u\nTerminal=false\n\n[Desktop Action new-window]\nName=New Window\nExec=firefox --new-window\n";

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-pc-launch-{tag}-{}-{}",
            std::process::id(),
            fastrand::u64(..)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fakes_with_apps(tag: &str, files: &[(&str, &str)]) -> (Fakes, PathBuf) {
        let root = scratch(tag);
        for (name, content) in files {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        let fakes = Fakes {
            runner: FakeRunner::with_tools(&["gtk-launch", "xdg-open"]),
            app_dirs: vec![root.clone()],
            ..Fakes::default()
        };
        (fakes, root)
    }

    fn call(fakes: &Fakes, value: Value) -> Outcome {
        run(&fakes.env(), value.as_object().unwrap())
    }

    #[test]
    fn parses_only_the_main_group() {
        let entry = parse_entry("firefox", FIREFOX).unwrap();
        assert_eq!(entry.name, "Firefox Web Browser");
        assert_eq!(entry.exec, "firefox %u");
        assert!(!entry.terminal);
    }

    #[test]
    fn skips_hidden_and_non_apps() {
        assert!(parse_entry(
            "a",
            "[Desktop Entry]\nType=Application\nName=A\nExec=a\nNoDisplay=true"
        )
        .is_none());
        assert!(parse_entry("a", "[Desktop Entry]\nType=Link\nName=A\nExec=a").is_none());
        assert!(parse_entry("a", "[Desktop Entry]\nType=Application\nName=A").is_none());
    }

    #[test]
    fn splits_exec_lines() {
        assert_eq!(exec_words("firefox %u"), vec!["firefox"]);
        assert_eq!(
            exec_words(r#""/opt/my app/run" --flag "two words" %F"#),
            vec!["/opt/my app/run", "--flag", "two words"]
        );
        assert_eq!(
            exec_words("env A=1 prog 100%% %i"),
            vec!["env", "A=1", "prog", "100%"]
        );
    }

    #[test]
    fn app_directories_follow_the_xdg_rules() {
        let dirs = dirs_from(None, None, Some("/home/me".to_string()));
        assert_eq!(dirs[0], PathBuf::from("/home/me/.local/share/applications"));
        assert!(dirs.contains(&PathBuf::from("/usr/share/applications")));
        assert!(dirs.contains(&PathBuf::from(
            "/var/lib/flatpak/exports/share/applications"
        )));
        let custom = dirs_from(
            Some("/data".to_string()),
            Some("/a:/b".to_string()),
            Some("/home/me".to_string()),
        );
        assert_eq!(custom[0], PathBuf::from("/data/applications"));
        assert_eq!(custom[1], PathBuf::from("/a/applications"));
        assert_eq!(custom[2], PathBuf::from("/b/applications"));
    }

    #[test]
    fn finds_by_id_name_and_fragment() {
        let (fakes, root) = fakes_with_apps(
            "find",
            &[
                ("firefox.desktop", FIREFOX),
                (
                    "org.kde.dolphin.desktop",
                    "[Desktop Entry]\nType=Application\nName=Dolphin\nExec=dolphin %u",
                ),
                (
                    "kde/extra.desktop",
                    "[Desktop Entry]\nType=Application\nName=Extra\nExec=extra",
                ),
            ],
        );
        let entries = load_entries(&fakes.app_dirs);
        assert_eq!(find(&entries, "firefox").unwrap().id, "firefox");
        assert_eq!(find(&entries, "Firefox.desktop").unwrap().id, "firefox");
        assert_eq!(find(&entries, "dolphin").unwrap().id, "org.kde.dolphin");
        assert_eq!(find(&entries, "DOLPHIN").unwrap().name, "Dolphin");
        assert_eq!(find(&entries, "extra").unwrap().id, "kde-extra");
        assert!(find(&entries, "nothing")
            .unwrap_err()
            .contains("No installed app"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn earlier_directories_win_for_the_same_id() {
        let first = scratch("first");
        let second = scratch("second");
        fs::write(
            first.join("a.desktop"),
            "[Desktop Entry]\nType=Application\nName=Mine\nExec=mine",
        )
        .unwrap();
        fs::write(
            second.join("a.desktop"),
            "[Desktop Entry]\nType=Application\nName=Theirs\nExec=theirs",
        )
        .unwrap();
        let entries = load_entries(&[first.clone(), second.clone()]);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "Mine");
        let _ = fs::remove_dir_all(first);
        let _ = fs::remove_dir_all(second);
    }

    #[test]
    fn launches_through_gtk_launch() {
        let (fakes, root) = fakes_with_apps("gtk", &[("firefox.desktop", FIREFOX)]);
        fakes.runner.reply("gtk-launch firefox", 0, "");
        let out = call(&fakes, json!({"app": "firefox"}));
        assert_eq!(
            out.data.unwrap(),
            json!({"launched": "Firefox Web Browser", "id": "firefox"})
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn falls_back_to_the_exec_line() {
        let (mut fakes, root) = fakes_with_apps("exec", &[("firefox.desktop", FIREFOX)]);
        fakes.runner = FakeRunner::with_tools(&[]);
        let out = call(&fakes, json!({"app": "firefox"}));
        assert!(out.success);
        assert_eq!(fakes.runner.calls(), vec!["firefox"]);
        let _ = fs::remove_dir_all(root);
    }

    const KCALC: &str = "[Desktop Entry]\nType=Application\nName=KCalc\nName[de]=Taschenrechner\nGenericName=Scientific Calculator\nGenericName[es]=Calculadora cientifica\nKeywords=calculator;math;\nKeywords[es]=calculadora;matematicas;\nComment=Calculate everything\nExec=kcalc %u\n";

    fn kcalc_fakes(tag: &str) -> (Fakes, PathBuf) {
        fakes_with_apps(
            tag,
            &[
                ("org.kde.kcalc.desktop", KCALC),
                (
                    "org.kde.notes.desktop",
                    "[Desktop Entry]\nType=Application\nName=Notes\nComment=Keep a calculator of ideas\nExec=notes",
                ),
            ],
        )
    }

    #[test]
    fn matches_generic_names_and_keywords() {
        let (fakes, root) = kcalc_fakes("alias");
        let entries = load_entries(&fakes.app_dirs);
        assert_eq!(find(&entries, "calculator").unwrap().id, "org.kde.kcalc");
        assert_eq!(find(&entries, "Scientific").unwrap().id, "org.kde.kcalc");
        assert_eq!(find(&entries, "calculadora").unwrap().id, "org.kde.kcalc");
        assert_eq!(
            find(&entries, "taschenrechner").unwrap().id,
            "org.kde.kcalc"
        );
        assert_eq!(find(&entries, "math").unwrap().id, "org.kde.kcalc");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn comments_rank_below_names_and_keywords() {
        let (fakes, root) = kcalc_fakes("rank");
        let entries = load_entries(&fakes.app_dirs);
        assert_eq!(find(&entries, "everything").unwrap().id, "org.kde.kcalc");
        assert_eq!(find(&entries, "ideas").unwrap().id, "org.kde.notes");
        assert_eq!(find(&entries, "notes").unwrap().id, "org.kde.notes");
        assert_eq!(find(&entries, "kcalc").unwrap().id, "org.kde.kcalc");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn exact_names_beat_keyword_matches() {
        let (fakes, root) = fakes_with_apps(
            "exact",
            &[
                ("org.kde.kcalc.desktop", KCALC),
                (
                    "calculator.desktop",
                    "[Desktop Entry]\nType=Application\nName=Calculator\nExec=calc",
                ),
            ],
        );
        let entries = load_entries(&fakes.app_dirs);
        assert_eq!(find(&entries, "calculator").unwrap().id, "calculator");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn launches_by_keyword_through_gtk_launch() {
        let (fakes, root) = kcalc_fakes("kw");
        let out = call(&fakes, json!({"app": "calculator"}));
        assert_eq!(
            out.data.unwrap(),
            json!({"launched": "KCalc", "id": "org.kde.kcalc"})
        );
        assert_eq!(fakes.runner.calls(), vec!["gtk-launch org.kde.kcalc"]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn falls_back_to_gio_when_gtk_launch_fails() {
        let (mut fakes, root) = kcalc_fakes("gio");
        fakes.runner = FakeRunner::with_tools(&["gtk-launch", "gio", "kioclient"]);
        fakes.runner.reply("gtk-launch org.kde.kcalc", 1, "");
        let path = root
            .join("org.kde.kcalc.desktop")
            .to_string_lossy()
            .to_string();
        assert!(call(&fakes, json!({"app": "kcalc"})).success);
        assert_eq!(
            fakes.runner.calls(),
            vec![
                "gtk-launch org.kde.kcalc".to_string(),
                format!("gio launch {path}")
            ]
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn falls_back_to_kioclient_then_the_exec_line() {
        let (mut fakes, root) = kcalc_fakes("kio");
        fakes.runner = FakeRunner::with_tools(&["gtk-launch", "gio", "kioclient"]);
        let path = root
            .join("org.kde.kcalc.desktop")
            .to_string_lossy()
            .to_string();
        fakes.runner.reply("gtk-launch org.kde.kcalc", 1, "");
        fakes.runner.reply(&format!("gio launch {path}"), 1, "");
        assert!(call(&fakes, json!({"app": "kcalc"})).success);
        assert_eq!(
            fakes.runner.calls().last().unwrap(),
            &format!("kioclient exec {path}")
        );
        fakes.runner.reply(&format!("kioclient exec {path}"), 1, "");
        assert!(call(&fakes, json!({"app": "kcalc"})).success);
        assert_eq!(fakes.runner.calls().last().unwrap(), "kcalc");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reports_every_failed_attempt() {
        let (mut fakes, root) = fakes_with_apps(
            "fail",
            &[(
                "term.desktop",
                "[Desktop Entry]\nType=Application\nName=Term\nExec=term\nTerminal=true",
            )],
        );
        fakes.runner = FakeRunner::with_tools(&["gtk-launch"]);
        fakes.runner.reply("gtk-launch term", 1, "");
        let error = call(&fakes, json!({"app": "term"})).error.unwrap();
        assert!(error.contains("gtk-launch could not start Term"));
        assert!(error.contains("needs a terminal"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unknown_app_is_an_error() {
        let (fakes, root) = fakes_with_apps("none", &[]);
        assert!(call(&fakes, json!({"app": "ghost"}))
            .error
            .unwrap()
            .contains("ghost"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn opens_web_and_mail_links_only() {
        let fakes = Fakes {
            runner: FakeRunner::with_tools(&["xdg-open"]),
            ..Fakes::default()
        };
        assert!(call(&fakes, json!({"url": "https://example.com/a b"})).success);
        assert_eq!(
            fakes.runner.calls(),
            vec!["xdg-open https://example.com/a%20b"]
        );
        assert!(call(&fakes, json!({"url": "mailto:me@example.com"})).success);
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
            "ssh://host",
        ] {
            assert!(!call(&fakes, json!({"url": bad})).success, "{bad}");
        }
        assert_eq!(fakes.runner.calls().len(), 2);
    }

    #[test]
    fn opens_existing_absolute_paths() {
        let root = scratch("path");
        let file = root.join("note.txt");
        fs::write(&file, "x").unwrap();
        let fakes = Fakes {
            runner: FakeRunner::with_tools(&["xdg-open"]),
            ..Fakes::default()
        };
        let path = file.to_string_lossy().to_string();
        assert!(call(&fakes, json!({"path": path})).success);
        assert_eq!(fakes.runner.calls(), vec![format!("xdg-open {path}")]);
        assert!(call(&fakes, json!({"path": "relative/file"}))
            .error
            .unwrap()
            .contains("absolute"));
        assert!(call(&fakes, json!({"path": "/definitely/not/here"}))
            .error
            .unwrap()
            .contains("does not exist"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn needs_exactly_one_target() {
        let fakes = Fakes::default();
        assert!(call(&fakes, json!({})).error.unwrap().contains("one of"));
        assert!(call(&fakes, json!({"app": "a", "url": "https://x.y"}))
            .error
            .unwrap()
            .contains("only one"));
    }
}
