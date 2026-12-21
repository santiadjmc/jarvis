use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jarvis_desktop_lib::{
    build_client, download, spawn, upload, ConnectOptions, Credentials, EventSink, LinkState,
    StatusEvent,
};

#[derive(Default, Clone)]
struct Sink {
    statuses: Arc<Mutex<Vec<StatusEvent>>>,
    texts: Arc<Mutex<Vec<String>>>,
}

impl EventSink for Sink {
    fn status(&self, event: StatusEvent) {
        self.statuses.lock().unwrap().push(event);
    }

    fn text(&self, data: String) {
        self.texts.lock().unwrap().push(data);
    }

    fn binary(&self, _data: Vec<u8>) {}
}

impl Sink {
    async fn wait(&self, what: &str, check: impl Fn(&Sink) -> bool) {
        for _ in 0..1500 {
            if check(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!(
            "timed out waiting for {what}; statuses {:?}, texts {:?}",
            self.statuses.lock().unwrap(),
            self.texts.lock().unwrap()
        );
    }

    fn has_state(&self, state: LinkState) -> bool {
        self.statuses
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.state == state)
    }

    fn frames(&self, kind: &str) -> Vec<serde_json::Value> {
        self.texts
            .lock()
            .unwrap()
            .iter()
            .filter_map(|text| serde_json::from_str::<serde_json::Value>(text).ok())
            .filter(|frame| frame["type"] == kind)
            .collect()
    }

    async fn wait_frame(&self, kind: &str, request_id: &str) -> serde_json::Value {
        let what = format!("{kind} for {request_id}");
        self.wait(&what, |s| {
            s.frames(kind)
                .iter()
                .any(|frame| frame["requestId"] == request_id)
        })
        .await;
        self.frames(kind)
            .into_iter()
            .find(|frame| frame["requestId"] == request_id)
            .unwrap()
    }

    fn has_text(&self, needle: &str) -> bool {
        self.texts
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.contains(needle))
    }
}

struct Backend {
    child: Child,
    url: String,
    key: String,
}

impl Drop for Backend {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .unwrap()
}

fn start_backend() -> Option<Backend> {
    let required = std::env::var("JARVIS_DESKTOP_E2E").is_ok();
    let root = repo_root();
    let tsx = root.join("node_modules/.bin/tsx");
    if !tsx.exists() {
        assert!(!required, "the backend dependencies are not installed");
        eprintln!(
            "skipping the backend end-to-end test: run `npm ci` in the repository root first"
        );
        return None;
    }
    let mut child = Command::new(tsx)
        .arg("src/desktop/e2e/backendHarness.cts")
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("could not start the backend harness");
    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let info: serde_json::Value = loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .expect("could not read the harness output");
        assert!(read > 0, "the harness exited before it was ready");
        if let Some(payload) = line.trim().strip_prefix("READY ") {
            break serde_json::from_str(payload).expect("unexpected harness output");
        }
    };
    std::thread::spawn(move || {
        let mut discard = String::new();
        while reader
            .read_line(&mut discard)
            .map(|n| n > 0)
            .unwrap_or(false)
        {
            discard.clear();
        }
    });
    Some(Backend {
        child,
        url: info["url"].as_str().unwrap().to_string(),
        key: info["key"].as_str().unwrap().to_string(),
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn talks_to_the_real_backend_with_the_fake_provider() {
    let Some(backend) = start_backend() else {
        return;
    };

    let sink = Sink::default();
    let credentials = Credentials::new(&backend.url, &backend.key).unwrap();
    let handle = spawn(
        credentials,
        ConnectOptions::default(),
        Arc::new(sink.clone()),
    );
    sink.wait("the greeting", |s| {
        s.has_state(LinkState::Open) && s.has_text("\"type\":\"connected\"")
    })
    .await;

    let greeting: serde_json::Value = serde_json::from_str(&sink.texts.lock().unwrap()[0]).unwrap();
    assert_eq!(greeting["type"], "connected");
    assert!(greeting["features"].is_array());

    let request = serde_json::json!({
        "type": "chat",
        "id": "0b0c5a2e-6a52-4a39-9d0e-0d6a5f3a9a11",
        "content": "hello",
        "timestamp": 1_766_200_000_000u64,
    });
    handle.send_text(request.to_string()).unwrap();
    sink.wait("the reply", |s| {
        s.has_text("\"type\":\"stream_end\"") && s.has_text("Hello from the fake provider")
    })
    .await;

    handle.close();
    sink.wait("a clean close", |s| s.has_state(LinkState::Closed))
        .await;

    let wrong = Sink::default();
    let bad = Credentials::new(&backend.url, "jvs_definitely_wrong").unwrap();
    let _handle = spawn(bad, ConnectOptions::default(), Arc::new(wrong.clone()));
    wrong
        .wait("the rejection", |s| s.has_state(LinkState::Closed))
        .await;
    let last = wrong.statuses.lock().unwrap().last().cloned().unwrap();
    assert_eq!(last.code, Some(4003));
    assert!(!last.will_reconnect);
}

const PNG_1X1: [u8; 67] = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
    0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4e, 0x44, 0xae,
];

fn uuid(n: u32) -> String {
    format!("0b0c5a2e-6a52-4a39-9d0e-{n:012}")
}

#[tokio::test(flavor = "multi_thread")]
async fn chat_history_sessions_and_image_upload_round_trip() {
    let Some(backend) = start_backend() else {
        return;
    };
    let credentials = Credentials::new(&backend.url, &backend.key).unwrap();
    let client = build_client();

    let uploaded = upload(
        &client,
        &credentials,
        "pixel.png",
        "image/png",
        PNG_1X1.to_vec(),
    )
    .await
    .unwrap();
    assert_eq!(uploaded.name, "pixel.png");
    assert_eq!(uploaded.mime, "image/png");
    assert_eq!(uploaded.size, PNG_1X1.len() as u64);
    let fetched = download(&client, &credentials, &uploaded.reference)
        .await
        .unwrap();
    assert_eq!(fetched, PNG_1X1.to_vec());

    let refused = upload(
        &client,
        &credentials,
        "fake.png",
        "image/png",
        b"not an image".to_vec(),
    )
    .await
    .unwrap_err();
    assert_eq!(refused.code(), "ATTACHMENT_UNSUPPORTED");
    let missing = download(
        &client,
        &credentials,
        "00000000-0000-4000-8000-000000000000",
    )
    .await
    .unwrap_err();
    assert_eq!(missing.code(), "ATTACHMENT_NOT_FOUND");

    let sink = Sink::default();
    let handle = spawn(
        credentials.clone(),
        ConnectOptions::default(),
        Arc::new(sink.clone()),
    );
    sink.wait("the greeting", |s| s.has_text("\"type\":\"connected\""))
        .await;

    let refused_id = uuid(9);
    handle
        .send_text(
            serde_json::json!({
                "type": "chat",
                "id": refused_id,
                "sessionId": "e2e-text-only",
                "model": "fake/fake-notools",
                "content": "what is in this picture?",
                "attachments": [{ "name": "pixel.png", "mime": "image/png", "ref": uploaded.reference }],
                "timestamp": 1_766_200_000_000u64,
            })
            .to_string(),
        )
        .unwrap();
    let no_vision = sink.wait_frame("error", &refused_id).await;
    assert_eq!(no_vision["code"], "MODEL_NO_VISION");

    let chat_id = uuid(1);
    let session = "e2e-session";
    handle
        .send_text(
            serde_json::json!({
                "type": "chat",
                "id": chat_id,
                "sessionId": session,
                "content": "what is in this picture?",
                "attachments": [{ "name": "pixel.png", "mime": "image/png", "ref": uploaded.reference }],
                "timestamp": 1_766_200_000_000u64,
            })
            .to_string(),
        )
        .unwrap();
    let ended = sink.wait_frame("stream_end", &chat_id).await;
    assert_eq!(ended["fullResponse"], "Hello from the fake provider");
    assert!(sink
        .frames("status")
        .iter()
        .any(|frame| frame["requestId"] == chat_id.as_str() && frame["tier"].is_string()));
    sink.wait("a session_updated push", |s| {
        s.frames("session_updated")
            .iter()
            .any(|frame| frame["sessionId"] == session)
    })
    .await;

    let list_id = uuid(2);
    handle
        .send_text(
            serde_json::json!({ "type": "sessions_list", "id": list_id, "limit": 10 }).to_string(),
        )
        .unwrap();
    let listed = sink.wait_frame("sessions_list_result", &list_id).await;
    let sessions = listed["sessions"].as_array().unwrap();
    assert!(sessions.iter().any(|entry| entry["sessionId"] == session));

    let history_id = uuid(3);
    handle
        .send_text(
            serde_json::json!({ "type": "history_get", "id": history_id, "sessionId": session })
                .to_string(),
        )
        .unwrap();
    let history = sink.wait_frame("history_result", &history_id).await;
    let messages = history["messages"].as_array().unwrap();
    let user = messages.iter().find(|m| m["role"] == "user").unwrap();
    assert_eq!(user["images"][0]["ref"], uploaded.reference.as_str());
    let reply = messages.iter().find(|m| m["role"] == "assistant").unwrap();
    assert_eq!(reply["content"], "Hello from the fake provider");

    let rename_id = uuid(4);
    handle
        .send_text(
            serde_json::json!({
                "type": "session_rename",
                "id": rename_id,
                "sessionId": session,
                "title": "Pixel check",
            })
            .to_string(),
        )
        .unwrap();
    let renamed = sink.wait_frame("session_rename_result", &rename_id).await;
    assert_eq!(renamed["title"], "Pixel check");

    let delete_id = uuid(5);
    handle
        .send_text(
            serde_json::json!({ "type": "session_delete", "id": delete_id, "sessionId": session })
                .to_string(),
        )
        .unwrap();
    sink.wait_frame("session_delete_result", &delete_id).await;
    sink.wait("a session_deleted push", |s| {
        s.frames("session_deleted")
            .iter()
            .any(|frame| frame["sessionId"] == session)
    })
    .await;

    handle.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn tool_approval_round_trip_with_a_denial() {
    let Some(backend) = start_backend() else {
        return;
    };
    let sink = Sink::default();
    let credentials = Credentials::new(&backend.url, &backend.key).unwrap();
    let handle = spawn(
        credentials,
        ConnectOptions::default(),
        Arc::new(sink.clone()),
    );
    sink.wait("the greeting", |s| s.has_text("\"type\":\"connected\""))
        .await;

    let chat_id = uuid(21);
    handle
        .send_text(
            serde_json::json!({
                "type": "chat",
                "id": chat_id,
                "sessionId": "e2e-approval",
                "content": "please write a file",
                "timestamp": 1_766_200_000_000u64,
            })
            .to_string(),
        )
        .unwrap();
    let call = sink.wait_frame("tool_call", &chat_id).await;
    assert_eq!(call["tool"], "write_file");
    assert_eq!(call["approvalRequired"], true);
    assert_eq!(call["params"]["path"], "/tmp/jarvis-e2e.txt");

    handle
        .send_text(
            serde_json::json!({
                "type": "tool_response",
                "id": uuid(22),
                "requestId": chat_id,
                "callId": call["callId"],
                "action": "deny",
            })
            .to_string(),
        )
        .unwrap();
    let result = sink.wait_frame("tool_result", &chat_id).await;
    assert_eq!(result["success"], false);
    sink.wait_frame("stream_end", &chat_id).await;
    handle.close();
}
