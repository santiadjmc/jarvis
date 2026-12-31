use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const KEEP: usize = 50;
const FILE: &str = "pc-undo.jsonl";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub id: u64,
    pub ts: u64,
    pub op: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(default)]
    pub undone: bool,
}

impl Record {
    pub fn brief(&self) -> Value {
        json!({
            "id": self.id,
            "ts": self.ts,
            "op": self.op,
            "path": self.path,
            "to": self.to,
            "undone": self.undone,
            "undoable": !self.undone,
        })
    }
}

#[derive(Debug, Clone)]
pub struct Journal {
    dir: PathBuf,
}

impl Journal {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn backups(&self) -> PathBuf {
        self.dir.join("undo")
    }

    fn file(&self) -> PathBuf {
        self.dir.join(FILE)
    }

    pub fn all(&self) -> Vec<Record> {
        std::fs::read_to_string(self.file())
            .map(|text| {
                text.lines()
                    .filter_map(|line| serde_json::from_str(line).ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn save(&self, records: &[Record]) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| format!("undo journal: {e}"))?;
        let mut text = String::new();
        for record in records {
            if let Ok(line) = serde_json::to_string(record) {
                text.push_str(&line);
                text.push('\n');
            }
        }
        let temp = self.dir.join(format!("{FILE}.tmp"));
        std::fs::write(&temp, text).map_err(|e| format!("undo journal: {e}"))?;
        std::fs::rename(&temp, self.file()).map_err(|e| format!("undo journal: {e}"))
    }

    pub fn append(&self, mut record: Record) -> Result<Record, String> {
        let mut records = self.all();
        record.id = records.iter().map(|r| r.id).max().unwrap_or(0) + 1;
        records.push(record.clone());
        while records.len() > KEEP {
            let old = records.remove(0);
            if let Some(backup) = old.backup {
                let _ = std::fs::remove_file(backup);
            }
        }
        self.save(&records)?;
        Ok(record)
    }

    pub fn mark_undone(&self, id: u64) -> Result<(), String> {
        let mut records = self.all();
        for record in records.iter_mut().filter(|r| r.id == id) {
            record.undone = true;
        }
        self.save(&records)
    }

    pub fn find(&self, id: u64) -> Option<Record> {
        self.all().into_iter().find(|r| r.id == id)
    }

    pub fn latest_open(&self) -> Option<Record> {
        self.all().into_iter().rev().find(|r| !r.undone)
    }

    pub fn recent(&self, limit: usize) -> Vec<Record> {
        let all = self.all();
        let skip = all.len().saturating_sub(limit);
        all.into_iter().skip(skip).rev().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("jarvis-journal-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn record(op: &str) -> Record {
        Record {
            id: 0,
            ts: 1,
            op: op.into(),
            path: "/a".into(),
            to: None,
            backup: None,
            hash: None,
            undone: false,
        }
    }

    #[test]
    fn ids_grow_and_survive_a_reopen() {
        let dir = scratch("ids");
        let journal = Journal::new(dir.clone());
        assert_eq!(journal.append(record("move")).unwrap().id, 1);
        assert_eq!(journal.append(record("copy")).unwrap().id, 2);
        let again = Journal::new(dir.clone());
        assert_eq!(again.all().len(), 2);
        assert_eq!(again.latest_open().unwrap().op, "copy");
        again.mark_undone(2).unwrap();
        assert_eq!(again.latest_open().unwrap().op, "move");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_the_last_entries_are_kept_and_old_backups_go() {
        let dir = scratch("keep");
        let journal = Journal::new(dir.clone());
        std::fs::create_dir_all(journal.backups()).unwrap();
        let old = journal.backups().join("first");
        std::fs::write(&old, "x").unwrap();
        let mut first = record("write");
        first.backup = Some(old.to_string_lossy().into_owned());
        journal.append(first).unwrap();
        for _ in 0..KEEP {
            journal.append(record("copy")).unwrap();
        }
        assert_eq!(journal.all().len(), KEEP);
        assert!(!old.exists());
        assert_eq!(journal.recent(3).len(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_garbled_line_is_skipped() {
        let dir = scratch("garbled");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE), "not json\n").unwrap();
        assert!(Journal::new(dir.clone()).all().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
