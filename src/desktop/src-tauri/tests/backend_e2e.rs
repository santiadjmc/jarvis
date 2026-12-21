use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jarvis_desktop_lib::{spawn, ConnectOptions, Credentials, EventSink, LinkState, StatusEvent};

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
