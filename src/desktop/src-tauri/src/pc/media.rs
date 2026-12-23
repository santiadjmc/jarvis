use serde_json::{json, Value};

use super::env::{Env, PlayerState};
use super::{action, number, text, Outcome, Params};

const ACTIONS: [&str; 9] = [
    "list",
    "status",
    "play",
    "pause",
    "play_pause",
    "stop",
    "next",
    "previous",
    "seek",
];

pub fn run(env: &Env<'_>, params: &Params) -> Outcome {
    run_inner(env, params).into()
}

fn run_inner(env: &Env<'_>, params: &Params) -> Result<Value, String> {
    let action = action(params, &ACTIONS)?;
    let states = collect(env)?;
    if action == "list" {
        return Ok(json!({
            "players": states.iter().map(describe).collect::<Vec<_>>(),
        }));
    }
    let player = select(&states, text(params, "player").as_deref())?;
    match action.as_str() {
        "status" => return Ok(describe(player)),
        "seek" => seek(env, player, params)?,
        other => {
            let method = method_for(other).ok_or_else(|| format!("unknown action '{other}'"))?;
            env.bus.mpris_control(&player.bus_name, method)?;
        }
    }
    let after = env
        .bus
        .mpris_state(&player.bus_name)
        .map(|state| describe(&state))
        .unwrap_or(Value::Null);
    Ok(json!({ "action": action, "player": short_name(&player.bus_name), "now": after }))
}

fn collect(env: &Env<'_>) -> Result<Vec<PlayerState>, String> {
    let names = env.bus.mpris_players()?;
    Ok(names
        .iter()
        .filter_map(|name| env.bus.mpris_state(name).ok())
        .collect())
}

fn method_for(action: &str) -> Option<&'static str> {
    match action {
        "play" => Some("Play"),
        "pause" => Some("Pause"),
        "play_pause" => Some("PlayPause"),
        "stop" => Some("Stop"),
        "next" => Some("Next"),
        "previous" => Some("Previous"),
        _ => None,
    }
}

fn seek(env: &Env<'_>, player: &PlayerState, params: &Params) -> Result<(), String> {
    if !player.can_seek {
        return Err(format!(
            "{} does not allow seeking right now",
            player.identity
        ));
    }
    let offset_us = if let Some(offset) = number(params, "offsetSeconds") {
        seconds_to_us(offset)
    } else if let Some(position) = number(params, "positionSeconds") {
        if position < 0.0 {
            return Err("positionSeconds cannot be negative".to_string());
        }
        let current = player
            .position_us
            .ok_or_else(|| format!("{} does not report its position", player.identity))?;
        seconds_to_us(position) - current
    } else {
        return Err("seek needs offsetSeconds or positionSeconds".to_string());
    };
    env.bus.mpris_seek(&player.bus_name, offset_us)
}

fn seconds_to_us(seconds: f64) -> i64 {
    (seconds * 1_000_000.0).round() as i64
}

pub fn short_name(bus_name: &str) -> String {
    bus_name
        .strip_prefix("org.mpris.MediaPlayer2.")
        .unwrap_or(bus_name)
        .to_string()
}

fn select<'a>(states: &'a [PlayerState], wanted: Option<&str>) -> Result<&'a PlayerState, String> {
    if states.is_empty() {
        return Err("No media player is running.".to_string());
    }
    if let Some(wanted) = wanted {
        let wanted = wanted.to_lowercase();
        let found = states.iter().find(|state| {
            short_name(&state.bus_name).to_lowercase().contains(&wanted)
                || state.identity.to_lowercase().contains(&wanted)
        });
        return found.ok_or_else(|| {
            let running: Vec<String> = states.iter().map(|s| short_name(&s.bus_name)).collect();
            format!(
                "No player matches '{wanted}'. Running: {}.",
                running.join(", ")
            )
        });
    }
    states
        .iter()
        .find(|state| state.status == "Playing")
        .or_else(|| states.iter().find(|state| state.status == "Paused"))
        .or_else(|| states.first())
        .ok_or_else(|| "No media player is running.".to_string())
}

fn describe(state: &PlayerState) -> Value {
    json!({
        "player": short_name(&state.bus_name),
        "name": state.identity,
        "status": state.status,
        "title": state.title,
        "artist": if state.artists.is_empty() { Value::Null } else { json!(state.artists.join(", ")) },
        "album": state.album,
        "positionSeconds": state.position_us.map(|us| round1(us as f64 / 1_000_000.0)),
        "lengthSeconds": state.length_us.map(|us| round1(us as f64 / 1_000_000.0)),
        "canSeek": state.can_seek,
    })
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;

    fn state(bus: &str, identity: &str, status: &str) -> PlayerState {
        PlayerState {
            bus_name: format!("org.mpris.MediaPlayer2.{bus}"),
            identity: identity.to_string(),
            status: status.to_string(),
            title: Some("Song".to_string()),
            artists: vec!["A".to_string(), "B".to_string()],
            album: Some("Album".to_string()),
            position_us: Some(30_000_000),
            length_us: Some(200_000_000),
            can_seek: true,
        }
    }

    fn fakes() -> Fakes {
        let mut fakes = Fakes::default();
        for s in [
            state("vlc", "VLC media player", "Paused"),
            state("spotify", "Spotify", "Playing"),
        ] {
            fakes.bus.players.push(s.bus_name.clone());
            fakes.bus.states.insert(s.bus_name.clone(), s);
        }
        fakes
    }

    fn call(fakes: &Fakes, value: Value) -> Outcome {
        run(&fakes.env(), value.as_object().unwrap())
    }

    #[test]
    fn list_describes_every_player() {
        let out = call(&fakes(), json!({"action": "list"}));
        let players = out.data.unwrap()["players"].clone();
        assert_eq!(players.as_array().unwrap().len(), 2);
        assert_eq!(players[1]["player"], "spotify");
        assert_eq!(players[1]["artist"], "A, B");
    }

    #[test]
    fn status_prefers_the_playing_player() {
        let out = call(&fakes(), json!({"action": "status"}));
        let data = out.data.unwrap();
        assert_eq!(data["player"], "spotify");
        assert_eq!(data["positionSeconds"], 30.0);
        assert_eq!(data["lengthSeconds"], 200.0);
    }

    #[test]
    fn named_player_matches_by_name_or_identity() {
        let by_identity = call(
            &fakes(),
            json!({"action": "status", "player": "media player"}),
        );
        assert_eq!(by_identity.data.unwrap()["player"], "vlc");
        let missing = call(&fakes(), json!({"action": "status", "player": "tidal"}));
        assert!(missing.error.unwrap().contains("Running: vlc, spotify"));
    }

    #[test]
    fn transport_actions_call_the_right_method() {
        let f = fakes();
        for (action, method) in [
            ("play", "Play"),
            ("pause", "Pause"),
            ("play_pause", "PlayPause"),
            ("stop", "Stop"),
            ("next", "Next"),
            ("previous", "Previous"),
        ] {
            let out = call(&f, json!({"action": action, "player": "vlc"}));
            assert!(out.success, "{action}");
            assert_eq!(
                f.bus.calls().last().unwrap(),
                &format!("org.mpris.MediaPlayer2.vlc {method}")
            );
        }
    }

    #[test]
    fn seek_relative_and_absolute() {
        let f = fakes();
        assert!(call(&f, json!({"action": "seek", "offsetSeconds": -10})).success);
        assert_eq!(
            f.bus.calls().last().unwrap(),
            "org.mpris.MediaPlayer2.spotify Seek -10000000"
        );
        assert!(call(&f, json!({"action": "seek", "positionSeconds": 100})).success);
        assert_eq!(
            f.bus.calls().last().unwrap(),
            "org.mpris.MediaPlayer2.spotify Seek 70000000"
        );
    }

    #[test]
    fn seek_validates_input() {
        let f = fakes();
        assert!(call(&f, json!({"action": "seek"}))
            .error
            .unwrap()
            .contains("offsetSeconds or positionSeconds"));
        assert!(call(&f, json!({"action": "seek", "positionSeconds": -1}))
            .error
            .unwrap()
            .contains("negative"));
        let mut f = fakes();
        f.bus
            .states
            .get_mut("org.mpris.MediaPlayer2.spotify")
            .unwrap()
            .can_seek = false;
        assert!(call(&f, json!({"action": "seek", "offsetSeconds": 5}))
            .error
            .unwrap()
            .contains("does not allow seeking"));
    }

    #[test]
    fn no_players_is_a_clear_error() {
        let out = call(&Fakes::default(), json!({"action": "play"}));
        assert_eq!(out.error.unwrap(), "No media player is running.");
        let list = call(&Fakes::default(), json!({"action": "list"}));
        assert_eq!(list.data.unwrap()["players"], json!([]));
    }

    #[test]
    fn short_name_drops_the_prefix() {
        assert_eq!(
            short_name("org.mpris.MediaPlayer2.vlc.instance42"),
            "vlc.instance42"
        );
        assert_eq!(short_name("other"), "other");
    }
}
