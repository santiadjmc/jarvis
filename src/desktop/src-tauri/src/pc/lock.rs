use serde_json::json;

use super::env::Env;
use super::Outcome;

pub fn run(env: &Env<'_>) -> Outcome {
    let bus_error = match env.bus.lock_screen() {
        Ok(()) => return Outcome::ok(json!({ "locked": true, "via": "screensaver" })),
        Err(error) => error,
    };
    match env.runner.run("loginctl", &["lock-session"]) {
        Ok(output) if output.code == 0 => Outcome::ok(json!({ "locked": true, "via": "loginctl" })),
        Ok(output) => Outcome::fail(format!(
            "Could not lock the screen. ScreenSaver: {bus_error}. loginctl: {}",
            output.stderr.trim()
        )),
        Err(error) => Outcome::fail(format!(
            "Could not lock the screen. ScreenSaver: {bus_error}. loginctl: {error}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;

    #[test]
    fn uses_the_screensaver_service_first() {
        let fakes = Fakes::default();
        let out = run(&fakes.env());
        assert_eq!(out.data.unwrap()["via"], "screensaver");
        assert!(fakes.runner.calls().is_empty());
    }

    #[test]
    fn falls_back_to_loginctl() {
        let mut fakes = Fakes::default();
        fakes.bus.lock = Err("no service".to_string());
        fakes.runner.reply("loginctl lock-session", 0, "");
        let out = run(&fakes.env());
        assert_eq!(out.data.unwrap()["via"], "loginctl");
    }

    #[test]
    fn reports_both_failures() {
        let mut fakes = Fakes::default();
        fakes.bus.lock = Err("no service".to_string());
        let out = run(&fakes.env());
        let error = out.error.unwrap();
        assert!(error.contains("no service"));
        assert!(error.contains("loginctl"));
    }
}
