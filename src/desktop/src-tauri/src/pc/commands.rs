use std::sync::LazyLock;

use serde_json::Value;

use super::calls::Calls;
use super::{Outcome, Params};

static CALLS: LazyLock<Calls> = LazyLock::new(Calls::default);

#[tauri::command]
pub fn pc_capabilities() -> Vec<String> {
    super::capabilities()
}

#[tauri::command]
pub async fn pc_execute(call_id: String, name: String, params: Value) -> Outcome {
    let params: Params = match params {
        Value::Object(map) => map,
        Value::Null => Params::new(),
        _ => return Outcome::fail("params must be an object"),
    };
    tauri::async_runtime::spawn_blocking(move || {
        CALLS.once(&call_id, || super::execute(&name, &params))
    })
    .await
    .unwrap_or_else(|error| Outcome::fail(format!("the action crashed: {error}")))
}
