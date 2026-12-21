use serde_json::json;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

const FILE: &str = "connection.json";
const SERVER_URL: &str = "serverUrl";

pub fn load_server_url(app: &AppHandle) -> Result<Option<String>, tauri_plugin_store::Error> {
    let store = app.store(FILE)?;
    Ok(store
        .get(SERVER_URL)
        .and_then(|value| value.as_str().map(str::to_string))
        .filter(|value| !value.is_empty()))
}

pub fn save_server_url(app: &AppHandle, url: &str) -> Result<(), tauri_plugin_store::Error> {
    let store = app.store(FILE)?;
    store.set(SERVER_URL, json!(url));
    store.save()
}

pub fn clear_server_url(app: &AppHandle) -> Result<(), tauri_plugin_store::Error> {
    let store = app.store(FILE)?;
    store.delete(SERVER_URL);
    store.save()
}
