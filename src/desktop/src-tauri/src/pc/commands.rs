use std::sync::LazyLock;

use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::calls::Calls;
use super::{Outcome, Params};
use crate::control::audit::summarize_args;
use crate::control::{kill, CallMeta, ControlState};

static CALLS: LazyLock<Calls> = LazyLock::new(Calls::default);

#[tauri::command]
pub fn pc_capabilities() -> Vec<String> {
    super::capabilities()
}

#[tauri::command]
pub async fn pc_execute(
    app: AppHandle,
    call_id: String,
    name: String,
    params: Value,
    session_id: Option<String>,
    risk: Option<String>,
) -> Outcome {
    let params: Params = match params {
        Value::Object(map) => map,
        Value::Null => Params::new(),
        _ => return Outcome::fail("params must be an object"),
    };
    let level = risk.clone();
    let meta = CallMeta {
        call_id: call_id.clone(),
        tool: name.clone(),
        session_id,
        risk,
        args: summarize_args(&Value::Object(params.clone())),
    };
    app.state::<ControlState>()
        .run_guarded(kill::global(), meta, move || {
            CALLS.once(&call_id, || {
                super::execute(&name, &params, level.as_deref())
            })
        })
        .await
}
