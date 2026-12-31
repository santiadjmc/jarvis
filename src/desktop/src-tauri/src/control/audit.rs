use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const SEP: char = '\u{1f}';
const MAX_ARGS: usize = 400;
const MAX_SUMMARY: usize = 200;
const MAX_VALUE: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub seq: u64,
    pub ts: u64,
    pub device_id: String,
    pub session_id: String,
    pub tool: String,
    pub risk: String,
    pub outcome: String,
    pub duration_ms: u64,
    pub args: String,
    pub summary: String,
    pub prev_hash: String,
    pub hash: String,
}

#[derive(Debug, Clone)]
pub struct Draft {
    pub ts: u64,
    pub session_id: String,
    pub tool: String,
    pub risk: String,
    pub outcome: String,
    pub duration_ms: u64,
    pub args: String,
    pub summary: String,
}

fn clean(value: &str) -> String {
    value
        .replace(SEP, " ")
        .replace("\r\n", " ")
        .replace('\n', " ")
}

fn canonical(entry: &Entry) -> String {
    [
        entry.seq.to_string(),
        entry.ts.to_string(),
        clean(&entry.device_id),
        clean(&entry.session_id),
        clean(&entry.tool),
        clean(&entry.risk),
        entry.outcome.clone(),
        entry.duration_ms.to_string(),
        clean(&entry.args),
        clean(&entry.summary),
    ]
    .join(&SEP.to_string())
}

pub fn hash_entry(prev: &str, entry: &Entry) -> String {
    let digest = Sha256::digest(format!("{prev}\n{}", canonical(entry)).as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub ok: bool,
    pub checked: u64,
    pub broken_at: Option<u64>,
    pub reason: Option<String>,
}

pub fn verify_entries(entries: &[Entry]) -> Check {
    let mut checked = 0;
    let mut prev = entries
        .first()
        .map(|first| {
            if first.seq == 0 {
                GENESIS.to_string()
            } else {
                first.prev_hash.clone()
            }
        })
        .unwrap_or_else(|| GENESIS.to_string());
    let mut expected = entries.first().map(|first| first.seq);
    for entry in entries {
        let broken = |reason: &str| Check {
            ok: false,
            checked,
            broken_at: Some(entry.seq),
            reason: Some(reason.to_string()),
        };
        if Some(entry.seq) != expected {
            return broken("sequence gap");
        }
        if entry.prev_hash != prev {
            return broken("previous hash does not match the chain");
        }
        if hash_entry(&prev, entry) != entry.hash {
            return broken("entry was altered after it was written");
        }
        prev = entry.hash.clone();
        expected = Some(entry.seq + 1);
        checked += 1;
    }
    Check {
        ok: true,
        checked,
        broken_at: None,
        reason: None,
    }
}

struct Head {
    next_seq: u64,
    last_hash: String,
}

pub struct AuditLog {
    path: PathBuf,
    device_id: String,
    head: Mutex<Head>,
}

pub fn read_entries(path: &Path) -> Vec<Entry> {
    fs::read_to_string(path)
        .map(|text| {
            text.lines()
                .filter_map(|line| serde_json::from_str::<Entry>(line).ok())
                .collect()
        })
        .unwrap_or_default()
}

pub fn file_name(device_id: &str) -> String {
    let safe: String = device_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    format!("audit-{safe}.jsonl")
}

impl AuditLog {
    pub fn open(dir: &Path, device_id: &str) -> Self {
        let path = dir.join(file_name(device_id));
        let entries = read_entries(&path);
        let head = entries
            .last()
            .map(|last| Head {
                next_seq: last.seq + 1,
                last_hash: last.hash.clone(),
            })
            .unwrap_or(Head {
                next_seq: 0,
                last_hash: GENESIS.to_string(),
            });
        Self {
            path,
            device_id: device_id.to_string(),
            head: Mutex::new(head),
        }
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn append(&self, draft: Draft) -> std::io::Result<Entry> {
        let mut head = self.head.lock().unwrap_or_else(|e| e.into_inner());
        let mut entry = Entry {
            seq: head.next_seq,
            ts: draft.ts,
            device_id: self.device_id.clone(),
            session_id: draft.session_id,
            tool: draft.tool,
            risk: draft.risk,
            outcome: draft.outcome,
            duration_ms: draft.duration_ms,
            args: draft.args,
            summary: draft.summary,
            prev_hash: head.last_hash.clone(),
            hash: String::new(),
        };
        entry.hash = hash_entry(&entry.prev_hash, &entry);
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        let line = serde_json::to_string(&entry).map_err(std::io::Error::other)?;
        file.write_all(format!("{line}\n").as_bytes())?;
        file.sync_data()?;
        head.next_seq = entry.seq + 1;
        head.last_hash = entry.hash.clone();
        Ok(entry)
    }

    pub fn recent(&self, limit: usize) -> Vec<Entry> {
        let entries = read_entries(&self.path);
        let skip = entries.len().saturating_sub(limit);
        entries.into_iter().skip(skip).rev().collect()
    }

    pub fn after(&self, seq: Option<u64>, limit: usize) -> Vec<Entry> {
        read_entries(&self.path)
            .into_iter()
            .filter(|entry| seq.is_none_or(|last| entry.seq > last))
            .take(limit)
            .collect()
    }

    pub fn verify(&self) -> Check {
        verify_entries(&read_entries(&self.path))
    }
}

const SECRET_KEYS: [&str; 11] = [
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "api_key",
    "auth",
    "otp",
    "cookie",
    "credential",
    "private",
];
const CONTENT_KEYS: [&str; 5] = ["text", "body", "content", "data", "message"];

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let head: String = text.chars().take(max).collect();
        format!("{head}…")
    }
}

fn strip_url(value: &str) -> Option<String> {
    let (scheme, rest) = value.split_once("://")?;
    if !matches!(scheme, "http" | "https" | "ftp" | "ws" | "wss") {
        return None;
    }
    let rest = rest.split(['?', '#']).next().unwrap_or(rest);
    let rest = rest.rsplit_once('@').map(|(_, host)| host).unwrap_or(rest);
    Some(format!("{scheme}://{rest}"))
}

fn looks_secret(value: &str) -> bool {
    let compact = value.trim();
    compact.len() >= 32
        && !compact.contains(char::is_whitespace)
        && compact
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_=+/.".contains(c))
}

fn redact_value(key: &str, value: &Value, depth: usize) -> Value {
    let lower = key.to_ascii_lowercase();
    if SECRET_KEYS.iter().any(|secret| lower.contains(secret)) {
        return Value::String("[redacted]".into());
    }
    match value {
        Value::String(text) => {
            if CONTENT_KEYS.contains(&lower.as_str()) {
                return Value::String(format!("<{} chars>", text.chars().count()));
            }
            if let Some(url) = strip_url(text) {
                return Value::String(clip(&url, MAX_VALUE));
            }
            if looks_secret(text) {
                return Value::String("[redacted]".into());
            }
            Value::String(clip(text, MAX_VALUE))
        }
        Value::Array(items) if depth < 2 => Value::Array(
            items
                .iter()
                .take(8)
                .map(|item| redact_value(key, item, depth + 1))
                .collect(),
        ),
        Value::Object(map) if depth < 2 => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), redact_value(k, v, depth + 1)))
                .collect(),
        ),
        Value::Array(_) | Value::Object(_) => Value::String("…".into()),
        other => other.clone(),
    }
}

pub fn summarize_args(params: &Value) -> String {
    let redacted = match params {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), redact_value(k, v, 0)))
                .collect(),
        ),
        Value::Null => return "{}".into(),
        other => redact_value("value", other, 0),
    };
    clip(&redacted.to_string(), MAX_ARGS)
}

pub fn summarize_outcome(success: bool, data: Option<&Value>, error: Option<&str>) -> String {
    if !success {
        let message = error.unwrap_or("failed");
        let words: Vec<&str> = message
            .split_whitespace()
            .map(|word| {
                if looks_secret(word) {
                    "[redacted]"
                } else {
                    word
                }
            })
            .collect();
        return clip(&words.join(" "), MAX_SUMMARY);
    }
    match data {
        Some(Value::Object(map)) if map.get("fingerprint").is_some_and(Value::is_object) => {
            let print = &map["fingerprint"];
            let hash = print["sha256"].as_str().unwrap_or("");
            clip(
                &format!(
                    "ok screenshot sha256={} bytes={} {}x{}",
                    &hash[..hash.len().min(16)],
                    print["bytes"],
                    print["width"],
                    print["height"]
                ),
                MAX_SUMMARY,
            )
        }
        Some(Value::Object(map)) => {
            let keys: Vec<&str> = map.keys().map(String::as_str).take(8).collect();
            clip(&format!("ok keys={}", keys.join(",")), MAX_SUMMARY)
        }
        Some(Value::Array(items)) => format!("ok items={}", items.len()),
        _ => "ok".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jarvis-audit-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn draft(tool: &str) -> Draft {
        Draft {
            ts: 1_700_000_000_000,
            session_id: "s1".into(),
            tool: tool.into(),
            risk: "R1".into(),
            outcome: "ok".into(),
            duration_ms: 5,
            args: "{}".into(),
            summary: "ok".into(),
        }
    }

    #[test]
    fn a_screenshot_is_audited_by_hash_and_size_never_by_content() {
        let data = json!({
            "image": {"data": "AAAA".repeat(5000), "width": 1280},
            "fingerprint": {"sha256": "ab".repeat(32), "bytes": 91234, "width": 1280, "height": 720}
        });
        let summary = summarize_outcome(true, Some(&data), None);
        assert_eq!(
            summary,
            "ok screenshot sha256=abababababababab bytes=91234 1280x720"
        );
        assert!(!summary.contains("AAAA"));
    }

    #[test]
    fn entries_chain_and_survive_a_reopen() {
        let dir = scratch("chain");
        let log = AuditLog::open(&dir, "pc-1");
        let a = log.append(draft("pc_media")).unwrap();
        let b = log.append(draft("pc_volume")).unwrap();
        assert_eq!(a.prev_hash, GENESIS);
        assert_eq!(b.prev_hash, a.hash);
        let reopened = AuditLog::open(&dir, "pc-1");
        let c = reopened.append(draft("pc_notify")).unwrap();
        assert_eq!((c.seq, c.prev_hash.as_str()), (2, b.hash.as_str()));
        let check = reopened.verify();
        assert!(check.ok);
        assert_eq!(check.checked, 3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn editing_deleting_or_reordering_breaks_the_chain() {
        let dir = scratch("tamper");
        let log = AuditLog::open(&dir, "pc-1");
        for tool in ["a", "b", "c", "d"] {
            log.append(draft(tool)).unwrap();
        }
        let original = read_entries(log.path());
        let mut edited = original.clone();
        edited[1].tool = "pc_exec".into();
        let check = verify_entries(&edited);
        assert_eq!((check.ok, check.broken_at), (false, Some(1)));
        let mut removed = original.clone();
        removed.remove(2);
        assert!(!verify_entries(&removed).ok);
        let mut swapped = original.clone();
        swapped.swap(0, 1);
        assert!(!verify_entries(&swapped).ok);
        assert!(verify_entries(&original[2..]).ok);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_hash_matches_the_server_encoding() {
        let entry = Entry {
            seq: 0,
            ts: 1_700_000_000_000,
            device_id: "pc-1".into(),
            session_id: "s1".into(),
            tool: "pc_media".into(),
            risk: "R1".into(),
            outcome: "ok".into(),
            duration_ms: 5,
            args: "{\"action\":\"play\"}".into(),
            summary: "ok".into(),
            prev_hash: GENESIS.into(),
            hash: String::new(),
        };
        let text = format!(
            "{GENESIS}\n0{s}1700000000000{s}pc-1{s}s1{s}pc_media{s}R1{s}ok{s}5{s}{{\"action\":\"play\"}}{s}ok",
            s = SEP
        );
        let expected: String = Sha256::digest(text.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(hash_entry(GENESIS, &entry), expected);
        assert_eq!(
            hash_entry(GENESIS, &entry),
            "5339654056f9fb7808438a128db1e64c08f9c137697d45db8f8ca3f184d55fa4"
        );
    }

    #[test]
    fn pending_entries_come_back_after_a_cursor() {
        let dir = scratch("after");
        let log = AuditLog::open(&dir, "pc-1");
        for tool in ["a", "b", "c"] {
            log.append(draft(tool)).unwrap();
        }
        assert_eq!(log.after(None, 10).len(), 3);
        let rest = log.after(Some(0), 10);
        assert_eq!(rest.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(log.after(Some(2), 10).len(), 0);
        assert_eq!(log.recent(2)[0].tool, "c");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn secrets_and_contents_never_reach_the_log() {
        let args = summarize_args(&json!({
            "action": "type",
            "text": "hunter2 and my whole diary",
            "password": "x",
            "apiKey": "abc",
            "url": "https://user:pw@example.com/path?token=abc#frag",
            "blob": "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd",
        }));
        assert!(!args.contains("hunter2"));
        assert!(!args.contains("diary"));
        assert!(!args.contains("pw@"));
        assert!(!args.contains("token=abc"));
        assert!(!args.contains("AbCdEfGh"));
        assert!(args.contains("<26 chars>"));
        assert!(args.contains("https://example.com/path"));
        assert!(args.contains("\"action\":\"type\""));
        let error = summarize_outcome(
            false,
            None,
            Some("failed with AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd"),
        );
        assert!(error.contains("[redacted]"));
        let ok = summarize_outcome(true, Some(&json!({"clipboard": "secret stuff"})), None);
        assert_eq!(ok, "ok keys=clipboard");
    }

    #[test]
    fn long_values_are_clipped() {
        let args = summarize_args(&json!({"title": "x".repeat(500)}));
        assert!(args.chars().count() <= MAX_ARGS + 1);
    }

    #[test]
    fn each_device_gets_its_own_file() {
        assert_eq!(file_name("a/b c"), "audit-a_b_c.jsonl");
        assert_ne!(file_name("pc-1"), file_name("pc-2"));
    }
}
