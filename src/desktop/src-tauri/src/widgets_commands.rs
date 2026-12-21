use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::widgets::{self, MonitorInfo, WidgetSettings, WidgetState};

#[tauri::command]
pub async fn widgets_get(app: AppHandle) -> WidgetSettings {
    widgets::load(&app)
}

#[tauri::command]
pub async fn widgets_set(app: AppHandle, settings: WidgetSettings) -> WidgetSettings {
    widgets::commit(&app, settings)
}

#[tauri::command]
pub async fn widgets_resize(app: AppHandle, height: f64) {
    widgets::set_height(&app, height);
}

#[tauri::command]
pub async fn widgets_monitors(app: AppHandle) -> Vec<MonitorInfo> {
    widgets::monitor_infos(&app)
}

#[tauri::command]
pub async fn widgets_feed_set(app: AppHandle, feed: Value) {
    app.state::<WidgetState>().set_feed(feed.clone());
    let _ = app.emit(widgets::FEED, &feed);
}

#[tauri::command]
pub fn widgets_feed_get(state: State<'_, WidgetState>) -> Option<Value> {
    state.feed()
}
