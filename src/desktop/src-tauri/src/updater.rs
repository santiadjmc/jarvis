use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

use crate::commands::CommandError;

pub const ENABLED: bool = cfg!(jarvis_updater);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    pub enabled: bool,
    pub can_install: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

pub fn status_for(enabled: bool, os: &str, appimage: bool) -> UpdaterStatus {
    UpdaterStatus {
        enabled,
        can_install: enabled && (os != "linux" || appimage),
    }
}

pub fn status() -> UpdaterStatus {
    status_for(
        ENABLED,
        std::env::consts::OS,
        std::env::var_os("APPIMAGE").is_some(),
    )
}

fn disabled() -> CommandError {
    CommandError::new("updater_disabled", "This build does not receive updates.")
}

fn failed(error: impl std::fmt::Display) -> CommandError {
    CommandError::new("updater_failed", error.to_string())
}

#[tauri::command]
pub fn updater_status() -> UpdaterStatus {
    status()
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> Result<Option<UpdateInfo>, CommandError> {
    if !ENABLED {
        return Err(disabled());
    }
    let update = app
        .updater()
        .map_err(failed)?
        .check()
        .await
        .map_err(failed)?;
    Ok(update.map(|update| UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|date| date.to_string()),
    }))
}

#[tauri::command]
pub async fn updater_install(app: AppHandle) -> Result<(), CommandError> {
    if !status().can_install {
        return Err(disabled());
    }
    let update = app
        .updater()
        .map_err(failed)?
        .check()
        .await
        .map_err(failed)?;
    let Some(update) = update else {
        return Err(CommandError::new(
            "up_to_date",
            "There is no newer version to install.",
        ));
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(failed)?;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_without_the_signing_key_has_no_updater() {
        let status = status_for(false, "windows", false);
        assert!(!status.enabled && !status.can_install);
    }

    #[test]
    fn linux_installs_only_from_an_appimage() {
        assert!(status_for(true, "linux", true).can_install);
        let deb = status_for(true, "linux", false);
        assert!(deb.enabled && !deb.can_install);
    }

    #[test]
    fn windows_and_macos_install_in_place() {
        assert!(status_for(true, "windows", false).can_install);
        assert!(status_for(true, "macos", false).can_install);
    }

    #[test]
    fn the_flag_follows_the_build_configuration() {
        assert_eq!(ENABLED, cfg!(jarvis_updater));
        assert_eq!(status().enabled, ENABLED);
    }

    #[test]
    fn status_serialises_for_the_frontend() {
        let json = serde_json::to_value(status_for(true, "macos", false)).unwrap();
        assert_eq!(json["enabled"], true);
        assert_eq!(json["canInstall"], true);
    }
}
