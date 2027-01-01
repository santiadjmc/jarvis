mod capture;
pub mod cast;
pub mod cast_portal;
pub mod config;
mod picture;
pub mod portal;

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::env::Env;
use super::wm::{self, Rect, Snapshot};
use super::{text, Outcome, Params};
use cast::Store;
use config::{matches, ScreenConfig, MAX_LONG_EDGE, MIN_LONG_EDGE};

fn store() -> Option<Store> {
    config::dir().map(Store::in_dir)
}

pub fn consent(env: &Env<'_>) -> Result<Value, String> {
    let store = store().ok_or("the settings folder is not ready yet")?;
    cast::consent(env, &store)
}

pub fn forget() -> Result<(), String> {
    let store = store().ok_or("the settings folder is not ready yet")?;
    store.forget()
}

pub fn set_dir(dir: std::path::PathBuf) {
    config::set_dir(dir);
}

pub fn run(env: &Env<'_>, params: &Params, risk: Option<&str>) -> Outcome {
    run_inner(
        env,
        params,
        risk,
        capture::Session::detect(),
        &ScreenConfig::load(),
        store().as_ref(),
    )
    .into()
}

pub fn status(env: &Env<'_>) -> Value {
    status_with(
        env,
        capture::Session::detect(),
        &ScreenConfig::load(),
        store().as_ref(),
    )
}

fn status_with(
    env: &Env<'_>,
    session: capture::Session,
    config: &ScreenConfig,
    cast: Option<&Store>,
) -> Value {
    let windows = if env.bus.kwin_present() {
        "kwin"
    } else if env.runner.exists("wmctrl") {
        "wmctrl"
    } else {
        "none"
    };
    let methods = capture::available(env, session, cast);
    let sharing = match cast {
        Some(store) => cast::status(env, store),
        None => json!({ "state": "unsupported", "reason": "the settings folder is not ready yet" }),
    };
    json!({
        "session": if session == capture::Session::Wayland { "wayland" } else { "x11" },
        "methods": methods,
        "windows": windows,
        "redaction": windows != "none",
        "sharing": sharing,
        "config": config,
    })
}

#[derive(Debug, PartialEq)]
enum Target {
    Screen,
    Monitor(usize),
    Region(Rect),
    Window(Option<String>),
}

#[derive(Debug, PartialEq)]
struct Request {
    target: Target,
    long_edge: Option<u32>,
    zoom: bool,
    redact: bool,
    allow_sensitive: bool,
}

fn flag(params: &Params, key: &str) -> Option<bool> {
    match params.get(key)? {
        Value::Bool(value) => Some(*value),
        Value::String(value) => match value.trim().to_lowercase().as_str() {
            "true" | "yes" | "1" => Some(true),
            "false" | "no" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn rank(risk: Option<&str>) -> u8 {
    match risk {
        Some("R1") => 1,
        Some("R2") => 2,
        Some("R3") => 3,
        _ => 0,
    }
}

fn parse(params: &Params) -> Result<Request, String> {
    let kind = text(params, "target")
        .unwrap_or_else(|| "screen".to_string())
        .to_lowercase();
    let target = match kind.as_str() {
        "screen" | "full" | "desktop" => Target::Screen,
        "monitor" | "display" | "output" => {
            let index = super::number(params, "monitor").unwrap_or(0.0);
            if !(0.0..=64.0).contains(&index) || index.fract() != 0.0 {
                return Err("monitor must be a whole number from the monitors list".to_string());
            }
            Target::Monitor(index as usize)
        }
        "region" | "area" => {
            let get = |key: &str| {
                super::number(params, key).ok_or_else(|| {
                    format!("region needs x, y, width and height ({key} is missing)")
                })
            };
            let region = Rect {
                x: get("x")?,
                y: get("y")?,
                width: get("width")?,
                height: get("height")?,
            };
            if region.width < 1.0
                || region.height < 1.0
                || region.width > 100_000.0
                || region.height > 100_000.0
            {
                return Err("the region needs a positive width and height".to_string());
            }
            Target::Region(region)
        }
        "window" | "active" | "active_window" => Target::Window(text(params, "window")),
        other => {
            return Err(format!(
                "unknown target '{other}', use screen, monitor, region or window"
            ))
        }
    };
    let long_edge = super::number(params, "longEdge").map(|n| {
        (n.round() as i64).clamp(i64::from(MIN_LONG_EDGE), i64::from(MAX_LONG_EDGE)) as u32
    });
    Ok(Request {
        target,
        long_edge,
        zoom: flag(params, "zoom").unwrap_or(false),
        redact: flag(params, "redact").unwrap_or(true),
        allow_sensitive: flag(params, "allowSensitive").unwrap_or(false),
    })
}

fn rect_json(r: Rect) -> Value {
    json!({ "x": r.x, "y": r.y, "width": r.width, "height": r.height })
}

fn round(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn run_inner(
    env: &Env<'_>,
    params: &Params,
    risk: Option<&str>,
    session: capture::Session,
    config: &ScreenConfig,
    cast: Option<&Store>,
) -> Result<Value, String> {
    let request = parse(params)?;
    if request.allow_sensitive && rank(risk) < 3 {
        return Err("allowSensitive needs the owner's highest-level approval".to_string());
    }
    if !request.redact && rank(risk) < 2 {
        return Err("redact false needs the owner's approval".to_string());
    }
    let looked = wm::snapshot(env);
    let known = looked.is_ok();
    let snapshot: Snapshot = looked.unwrap_or_default();
    let guarded = !config.redact_apps.is_empty() || !config.sensitive_apps.is_empty();
    if !known && request.redact && guarded {
        return Err("Windows cannot be listed on this desktop, so sensitive windows could not be blanked out. Pass redact false (needs the owner's approval) to capture anyway.".to_string());
    }
    if !request.allow_sensitive {
        if let Some(focused) = snapshot.focused() {
            if matches(&config.sensitive_apps, &focused.app, &focused.title) {
                return Err(format!(
                    "A sensitive app ({}) has the focus, so no screenshot was taken. Switch to another window first.",
                    focused.app
                ));
            }
        }
        if let Target::Window(Some(id)) = &request.target {
            let wanted = id.trim_matches(|c| c == '{' || c == '}').to_lowercase();
            if let Some(window) = snapshot
                .windows
                .iter()
                .find(|w| w.id.to_lowercase() == wanted)
            {
                if matches(&config.sensitive_apps, &window.app, &window.title) {
                    return Err(format!(
                        "That window belongs to a sensitive app ({}), so no screenshot was taken.",
                        window.app
                    ));
                }
            }
        }
    }

    let grab = capture::grab(env, session, cast)?;
    let mut image = picture::decode(&grab.bytes)?;
    let monitors: Vec<Rect> = snapshot.monitors.iter().map(|m| m.geometry).collect();
    let bounds = picture::union(&monitors).unwrap_or(Rect {
        x: 0.0,
        y: 0.0,
        width: f64::from(image.width()),
        height: f64::from(image.height()),
    });
    let frame = picture::Frame::new(bounds, image.width());

    let area = match &request.target {
        Target::Screen => bounds,
        Target::Monitor(index) => match snapshot.monitors.get(*index) {
            Some(monitor) => monitor.geometry,
            None if snapshot.monitors.is_empty() && *index == 0 => bounds,
            None => {
                return Err(format!(
                    "There is no monitor {index}; this desktop has {}.",
                    snapshot.monitors.len().max(1)
                ))
            }
        },
        Target::Region(region) => *region,
        Target::Window(id) => {
            let window = match id {
                Some(id) => {
                    let wanted = id.trim_matches(|c| c == '{' || c == '}').to_lowercase();
                    snapshot
                        .windows
                        .iter()
                        .find(|w| w.id.to_lowercase() == wanted)
                        .ok_or_else(|| format!("No window has the id {id}. Use pc_windows list."))?
                }
                None => snapshot
                    .focused()
                    .ok_or("No window has the focus right now.")?,
            };
            if window.geometry.width < 1.0 || window.geometry.height < 1.0 {
                return Err("That window has no visible area.".to_string());
            }
            window.geometry
        }
    };

    let mut blanked = 0usize;
    let mut apps: Vec<String> = Vec::new();
    if request.redact {
        for window in &snapshot.windows {
            if window.minimized || !matches(&config.redact_apps, &window.app, &window.title) {
                continue;
            }
            if request.allow_sensitive && window.focused {
                continue;
            }
            if picture::blank(&mut image, &frame, window.geometry) {
                blanked += 1;
                if !apps.contains(&window.app) {
                    apps.push(window.app.clone());
                }
            }
        }
    }

    let (cropped, covered) = picture::crop(&image, &frame, area)
        .ok_or("That area is outside the screen. Use the monitors list for valid coordinates.")?;
    let long_edge = if request.zoom {
        MAX_LONG_EDGE
    } else {
        request.long_edge.unwrap_or(config.long_edge)
    };
    let fitted = picture::fit(cropped, long_edge);
    let format = if request.zoom {
        picture::Format::Png
    } else {
        picture::Format::Jpeg
    };
    let encoded = picture::encode(&fitted, format)?;
    let digest = Sha256::digest(&encoded);
    let sha256: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    let scale = round(f64::from(fitted.width()) / covered.width);
    let monitor_list: Vec<Value> = if snapshot.monitors.is_empty() {
        vec![
            json!({ "index": 0, "name": "", "x": bounds.x, "y": bounds.y, "width": bounds.width, "height": bounds.height }),
        ]
    } else {
        snapshot
            .monitors
            .iter()
            .map(|m| json!({ "index": m.index, "name": m.name, "x": m.geometry.x, "y": m.geometry.y, "width": m.geometry.width, "height": m.geometry.height }))
            .collect()
    };
    let target = match request.target {
        Target::Screen => "screen",
        Target::Monitor(_) => "monitor",
        Target::Region(_) => "region",
        Target::Window(_) => "window",
    };
    Ok(json!({
        "image": {
            "mime": format.mime(),
            "width": fitted.width(),
            "height": fitted.height(),
            "bytes": encoded.len(),
            "data": base64::engine::general_purpose::STANDARD.encode(&encoded),
        },
        "target": target,
        "scale": scale,
        "capture": rect_json(covered),
        "desktop": rect_json(bounds),
        "mapBack": format!(
            "desktopX = {} + imageX / {scale}; desktopY = {} + imageY / {scale}",
            round(covered.x),
            round(covered.y)
        ),
        "monitors": monitor_list,
        "redaction": { "applied": request.redact, "blanked": blanked, "apps": apps },
        "method": grab.method,
        "fingerprint": { "sha256": sha256, "bytes": encoded.len(), "width": fitted.width(), "height": fitted.height() },
        "untrusted": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;
    use capture::Session;

    fn params(value: Value) -> Params {
        value.as_object().cloned().unwrap()
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        picture::encode(
            &picture::solid(width, height, [240, 240, 240, 255]),
            picture::Format::Png,
        )
        .unwrap()
    }

    fn rig(width: u32, height: u32, listing: Value) -> Fakes {
        let mut fakes = Fakes {
            runner: super::super::env::fake::FakeRunner::with_tools(&["spectacle"]),
            ..Fakes::default()
        };
        *fakes.runner.writes.lock().unwrap() = Some(png(width, height));
        fakes.bus.kwin_reply = Ok(listing.to_string());
        fakes
    }

    fn desktop(windows: Value) -> Value {
        json!({"ok": true, "windows": windows, "monitors": [
            {"index": 0, "name": "DP-1", "geometry": {"x": 0.0, "y": 0.0, "width": 1920.0, "height": 1080.0}, "scale": 1.0},
            {"index": 1, "name": "HDMI-1", "geometry": {"x": 1920.0, "y": 0.0, "width": 1280.0, "height": 1024.0}, "scale": 1.0}
        ]})
    }

    fn window(id: &str, app: &str, focused: bool, x: f64, y: f64, w: f64, h: f64) -> Value {
        json!({"id": id, "title": "t", "app": app, "pid": 1, "monitor": "DP-1", "focused": focused, "active": focused, "minimized": false,
               "geometry": {"x": x, "y": y, "width": w, "height": h}})
    }

    fn shoot(fakes: &Fakes, p: Value, risk: Option<&str>) -> Result<Value, String> {
        run_inner(
            &fakes.env(),
            &params(p),
            risk,
            Session::Wayland,
            &ScreenConfig::default(),
            None,
        )
    }

    fn pixel(data: &Value, x: u32, y: u32) -> [u8; 3] {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data["image"]["data"].as_str().unwrap())
            .unwrap();
        let image = picture::decode(&bytes).unwrap();
        let p = image.get_pixel(x, y).0;
        [p[0], p[1], p[2]]
    }

    #[test]
    fn a_full_capture_is_scaled_down_with_a_mapping_back() {
        let fakes = rig(
            3200,
            1080,
            desktop(json!([window("a", "kate", true, 0.0, 0.0, 500.0, 400.0)])),
        );
        let data = shoot(&fakes, json!({}), Some("R1")).unwrap();
        assert_eq!(data["image"]["width"], 1280);
        assert_eq!(data["image"]["mime"], "image/jpeg");
        assert_eq!(data["scale"], 0.4);
        assert_eq!(data["capture"]["width"], 3200.0);
        assert_eq!(data["untrusted"], true);
        assert!(data["mapBack"].as_str().unwrap().contains("imageX / 0.4"));
        assert_eq!(data["monitors"][1]["name"], "HDMI-1");
        assert_eq!(data["fingerprint"]["sha256"].as_str().unwrap().len(), 64);
        assert_eq!(data["method"], "spectacle");
    }

    #[test]
    fn a_region_can_be_zoomed_to_full_resolution() {
        let fakes = rig(3200, 1080, desktop(json!([])));
        let region = json!({"target": "region", "x": 100, "y": 100, "width": 800, "height": 600});
        let small = shoot(&fakes, region.clone(), Some("R1")).unwrap();
        assert_eq!(small["image"]["width"], 800);
        assert_eq!(small["scale"], 1.0);
        let zoomed = shoot(
            &fakes,
            json!({"target": "region", "x": 100, "y": 100, "width": 800, "height": 600, "zoom": true, "longEdge": 256}),
            Some("R1"),
        )
        .unwrap();
        assert_eq!(zoomed["image"]["width"], 800);
        assert_eq!(zoomed["image"]["mime"], "image/png");
        assert_eq!(zoomed["capture"]["x"], 100.0);
        let shrunk = shoot(
            &fakes,
            json!({"target": "region", "x": 0, "y": 0, "width": 1600, "height": 1000, "longEdge": 800}),
            Some("R1"),
        )
        .unwrap();
        assert_eq!(shrunk["image"]["width"], 800);
        assert_eq!(shrunk["scale"], 0.5);
    }

    #[test]
    fn a_monitor_and_the_focused_window_are_cropped_out() {
        let fakes = rig(
            3200,
            1080,
            desktop(json!([window(
                "w1", "kate", true, 200.0, 100.0, 600.0, 400.0
            )])),
        );
        let second = shoot(
            &fakes,
            json!({"target": "monitor", "monitor": 1}),
            Some("R1"),
        )
        .unwrap();
        assert_eq!(second["capture"]["x"], 1920.0);
        assert_eq!(second["image"]["width"], 1280);
        let active = shoot(&fakes, json!({"target": "window"}), Some("R1")).unwrap();
        assert_eq!(active["capture"]["width"], 600.0);
        assert_eq!(active["capture"]["y"], 100.0);
        let by_id = shoot(
            &fakes,
            json!({"target": "window", "window": "{W1}"}),
            Some("R1"),
        )
        .unwrap();
        assert_eq!(by_id["target"], "window");
        let missing = shoot(
            &fakes,
            json!({"target": "monitor", "monitor": 5}),
            Some("R1"),
        );
        assert!(missing.unwrap_err().contains("no monitor 5"));
        let nowhere = shoot(
            &fakes,
            json!({"target": "region", "x": 9000, "y": 0, "width": 10, "height": 10}),
            Some("R1"),
        );
        assert!(nowhere.unwrap_err().contains("outside the screen"));
    }

    #[test]
    fn password_manager_windows_are_blanked_before_anything_leaves() {
        let fakes = rig(
            3200,
            1080,
            desktop(json!([
                window("a", "kate", true, 0.0, 0.0, 500.0, 400.0),
                window(
                    "b",
                    "org.keepassxc.KeePassXC",
                    false,
                    1000.0,
                    500.0,
                    400.0,
                    300.0
                )
            ])),
        );
        let data = shoot(
            &fakes,
            json!({"target": "monitor", "longEdge": 1920}),
            Some("R1"),
        )
        .unwrap();
        assert_eq!(data["redaction"]["blanked"], 1);
        assert_eq!(data["redaction"]["apps"][0], "org.keepassxc.KeePassXC");
        let inside = pixel(&data, 1100, 600);
        let outside = pixel(&data, 100, 600);
        assert!(inside.iter().all(|v| *v < 60), "{inside:?}");
        assert!(outside.iter().all(|v| *v > 200), "{outside:?}");
    }

    #[test]
    fn redaction_off_needs_approval_and_keeps_the_window() {
        let fakes = rig(
            3200,
            1080,
            desktop(json!([
                window("a", "kate", true, 0.0, 0.0, 500.0, 400.0),
                window("b", "keepassxc", false, 1000.0, 500.0, 400.0, 300.0)
            ])),
        );
        let refused = shoot(&fakes, json!({"redact": false}), Some("R1"));
        assert!(refused.unwrap_err().contains("needs the owner's approval"));
        let data = shoot(
            &fakes,
            json!({"redact": false, "target": "monitor", "longEdge": 1920}),
            Some("R2"),
        )
        .unwrap();
        assert_eq!(data["redaction"]["applied"], false);
        assert!(pixel(&data, 1100, 600).iter().all(|v| *v > 200));
    }

    #[test]
    fn a_focused_sensitive_app_refuses_unless_the_top_tier_allows_it() {
        let fakes = rig(
            3200,
            1080,
            desktop(json!([window(
                "b",
                "org.keepassxc.KeePassXC",
                true,
                100.0,
                100.0,
                400.0,
                300.0
            )])),
        );
        let refused = shoot(&fakes, json!({}), Some("R1")).unwrap_err();
        assert!(refused.contains("sensitive app"));
        assert!(refused.contains("no screenshot was taken"));
        assert!(fakes.runner.calls().is_empty());
        let low = shoot(&fakes, json!({"allowSensitive": true}), Some("R2")).unwrap_err();
        assert!(low.contains("highest-level approval"));
        let allowed = shoot(
            &fakes,
            json!({"allowSensitive": true, "target": "window", "longEdge": 1920}),
            Some("R3"),
        )
        .unwrap();
        assert_eq!(allowed["redaction"]["blanked"], 0);
        assert!(pixel(&allowed, 50, 50).iter().all(|v| *v > 200));
    }

    #[test]
    fn asking_for_a_sensitive_window_by_id_is_refused() {
        let fakes = rig(
            3200,
            1080,
            desktop(json!([
                window("a", "kate", true, 0.0, 0.0, 500.0, 400.0),
                window("b", "bitwarden", false, 600.0, 0.0, 300.0, 300.0)
            ])),
        );
        let refused = shoot(
            &fakes,
            json!({"target": "window", "window": "b"}),
            Some("R1"),
        );
        assert!(refused.unwrap_err().contains("sensitive app (bitwarden)"));
    }

    #[test]
    fn without_window_geometry_the_default_capture_is_refused_rather_than_unredacted() {
        let mut fakes = Fakes::default();
        fakes.bus.kwin = false;
        fakes.runner = super::super::env::fake::FakeRunner::with_tools(&["spectacle"]);
        *fakes.runner.writes.lock().unwrap() = Some(png(800, 600));
        let refused = shoot(&fakes, json!({}), Some("R1")).unwrap_err();
        assert!(refused.contains("could not be blanked"));
        let data = shoot(&fakes, json!({"redact": false}), Some("R2")).unwrap();
        assert_eq!(data["image"]["width"], 800);
        assert_eq!(data["monitors"][0]["width"], 800.0);
        assert_eq!(data["scale"], 1.0);
    }

    #[test]
    fn status_reports_what_this_desktop_can_do() {
        let mut fakes = Fakes {
            runner: super::super::env::fake::FakeRunner::with_tools(&["grim"]),
            ..Fakes::default()
        };
        fakes.bus.kwin = false;
        let status = status_with(
            &fakes.env(),
            Session::Wayland,
            &ScreenConfig::default(),
            None,
        );
        assert_eq!(status["session"], "wayland");
        assert_eq!(status["methods"], json!(["grim", "the screenshot portal"]));
        assert_eq!(status["windows"], "none");
        assert_eq!(status["redaction"], false);
        assert_eq!(status["config"]["longEdge"], 1280);
        fakes.bus.kwin = true;
        let status = status_with(&fakes.env(), Session::X11, &ScreenConfig::default(), None);
        assert_eq!(status["windows"], "kwin");
        assert_eq!(status["redaction"], true);
    }

    #[test]
    fn bad_arguments_are_explained() {
        let fakes = rig(100, 100, desktop(json!([])));
        assert!(shoot(&fakes, json!({"target": "tv"}), Some("R1"))
            .unwrap_err()
            .contains("unknown target"));
        assert!(
            shoot(&fakes, json!({"target": "region", "x": 1}), Some("R1"))
                .unwrap_err()
                .contains("needs x, y, width and height")
        );
        assert!(shoot(
            &fakes,
            json!({"target": "region", "x": 1, "y": 1, "width": 0, "height": 5}),
            Some("R1")
        )
        .unwrap_err()
        .contains("positive"));
        assert!(shoot(
            &fakes,
            json!({"target": "monitor", "monitor": 1.5}),
            Some("R1")
        )
        .unwrap_err()
        .contains("whole number"));
    }

    #[test]
    fn the_result_never_embeds_more_than_one_copy_of_the_picture() {
        let fakes = rig(1920, 1080, desktop(json!([])));
        let data = shoot(&fakes, json!({}), Some("R1")).unwrap();
        let text = data.to_string();
        let encoded = data["image"]["data"].as_str().unwrap();
        assert_eq!(text.matches(&encoded[..64]).count(), 1);
    }
}
