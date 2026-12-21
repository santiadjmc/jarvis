use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

pub const RELEASES: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const MARKER: &str = ".ready";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Stt,
    Tts,
    Wake,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Family {
    StreamingTransducer,
    Whisper,
    Piper,
    Kokoro,
    Keywords,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub id: &'static str,
    pub kind: Kind,
    pub family: Family,
    pub label: &'static str,
    pub detail: &'static str,
    pub tag: &'static str,
    pub archive: &'static str,
    pub size_mb: u32,
    pub languages: &'static [&'static str],
    pub partials: bool,
    pub voices: &'static [&'static str],
}

pub const CATALOG: &[Spec] = &[
    Spec {
        id: "zipformer-en-20m",
        kind: Kind::Stt,
        family: Family::StreamingTransducer,
        label: "Zipformer English (streaming)",
        detail: "Fast, live partial text while you speak. English.",
        tag: "asr-models",
        archive: "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17-mobile",
        size_mb: 108,
        languages: &["en"],
        partials: true,
        voices: &[],
    },
    Spec {
        id: "whisper-tiny-en",
        kind: Kind::Stt,
        family: Family::Whisper,
        label: "Whisper tiny (English)",
        detail: "Small and quick. Text appears when you stop speaking.",
        tag: "asr-models",
        archive: "sherpa-onnx-whisper-tiny.en",
        size_mb: 118,
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "whisper-base-en",
        kind: Kind::Stt,
        family: Family::Whisper,
        label: "Whisper base (English)",
        detail: "More accurate than tiny, still fast on a laptop.",
        tag: "asr-models",
        archive: "sherpa-onnx-whisper-base.en",
        size_mb: 209,
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "piper-lessac",
        kind: Kind::Tts,
        family: Family::Piper,
        label: "Piper Lessac (US English)",
        detail: "Clear female voice.",
        tag: "tts-models",
        archive: "vits-piper-en_US-lessac-medium-int8",
        size_mb: 21,
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "piper-ryan",
        kind: Kind::Tts,
        family: Family::Piper,
        label: "Piper Ryan (US English)",
        detail: "Natural male voice.",
        tag: "tts-models",
        archive: "vits-piper-en_US-ryan-medium-int8",
        size_mb: 21,
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "piper-alan",
        kind: Kind::Tts,
        family: Family::Piper,
        label: "Piper Alan (British English)",
        detail: "Calm British male voice.",
        tag: "tts-models",
        archive: "vits-piper-en_GB-alan-medium-int8",
        size_mb: 21,
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "kokoro-en",
        kind: Kind::Tts,
        family: Family::Kokoro,
        label: "Kokoro (English, 11 voices)",
        detail: "Higher quality, larger download, more CPU.",
        tag: "tts-models",
        archive: "kokoro-int8-en-v0_19",
        size_mb: 103,
        languages: &["en"],
        partials: false,
        voices: &[
            "Default", "Bella", "Nicole", "Sarah", "Sky", "Adam", "Michael", "Emma", "Isabella",
            "George", "Lewis",
        ],
    },
    Spec {
        id: "kws-zipformer",
        kind: Kind::Wake,
        family: Family::Keywords,
        label: "Wake word model",
        detail: "Listens for your wake phrase on this computer. Nothing leaves it.",
        tag: "kws-models",
        archive: "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01-mobile",
        size_mb: 16,
        languages: &["en"],
        partials: false,
        voices: &[],
    },
];

pub fn spec(id: &str) -> Option<&'static Spec> {
    CATALOG.iter().find(|spec| spec.id == id)
}

impl Spec {
    pub fn url(&self) -> String {
        format!("{RELEASES}/{}/{}.tar.bz2", self.tag, self.archive)
    }

    pub fn size_bytes(&self) -> u64 {
        self.size_mb as u64 * 1_000_000
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("unknown model")]
    Unknown,
    #[error("that model is already downloading")]
    Busy,
    #[error("download failed: {0}")]
    Download(String),
    #[error("could not unpack the model: {0}")]
    Unpack(String),
    #[error("cancelled")]
    Cancelled,
    #[error("{0}")]
    Io(String),
}

impl From<std::io::Error> for ModelError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: String,
    pub state: ProgressState,
    pub received: u64,
    pub total: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressState {
    Downloading,
    Unpacking,
    Ready,
    Failed,
    Cancelled,
    Removed,
}

pub type ProgressSink = Arc<dyn Fn(Progress) + Send + Sync>;

pub struct ModelStore {
    root: PathBuf,
    http: reqwest::Client,
    base: Option<String>,
    active: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl ModelStore {
    pub fn new(root: PathBuf, http: reqwest::Client) -> Self {
        Self {
            root,
            http,
            base: None,
            active: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub fn with_base(mut self, base: String) -> Self {
        self.base = Some(base);
        self
    }

    pub fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }

    pub fn is_installed(&self, id: &str) -> bool {
        spec(id).is_some() && self.dir(id).join(MARKER).is_file()
    }

    pub fn is_downloading(&self, id: &str) -> bool {
        self.active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(id)
    }

    pub fn disk_bytes(&self, id: &str) -> u64 {
        dir_size(&self.dir(id))
    }

    pub fn remove(&self, id: &str) -> Result<(), ModelError> {
        spec(id).ok_or(ModelError::Unknown)?;
        let dir = self.dir(id);
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    pub fn cancel(&self, id: &str) {
        if let Some(flag) = self
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
        {
            flag.store(true, Ordering::Relaxed);
        }
    }

    fn url(&self, spec: &Spec) -> String {
        match &self.base {
            Some(base) => format!("{base}/{}.tar.bz2", spec.archive),
            None => spec.url(),
        }
    }

    pub async fn download(&self, id: &str, sink: ProgressSink) -> Result<(), ModelError> {
        let spec = spec(id).ok_or(ModelError::Unknown)?;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if active.contains_key(id) {
                return Err(ModelError::Busy);
            }
            active.insert(id.to_string(), cancel.clone());
        }
        let result = self.fetch(spec, &cancel, &sink).await;
        self.active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let tail = |state, error: Option<String>| Progress {
            id: id.to_string(),
            state,
            received: 0,
            total: 0,
            error,
        };
        match &result {
            Ok(()) => sink(Progress {
                id: id.to_string(),
                state: ProgressState::Ready,
                received: spec.size_bytes(),
                total: spec.size_bytes(),
                error: None,
            }),
            Err(ModelError::Cancelled) => sink(tail(ProgressState::Cancelled, None)),
            Err(error) => sink(tail(ProgressState::Failed, Some(error.to_string()))),
        }
        result
    }

    async fn fetch(
        &self,
        spec: &Spec,
        cancel: &AtomicBool,
        sink: &ProgressSink,
    ) -> Result<(), ModelError> {
        fs::create_dir_all(&self.root)?;
        let partial = self.root.join(format!("{}.partial", spec.id));
        let staging = self.root.join(format!("{}.staging", spec.id));
        let _ = fs::remove_dir_all(&staging);
        let outcome = self
            .fetch_inner(spec, cancel, sink, &partial, &staging)
            .await;
        let _ = fs::remove_file(&partial);
        let _ = fs::remove_dir_all(&staging);
        outcome
    }

    async fn fetch_inner(
        &self,
        spec: &Spec,
        cancel: &AtomicBool,
        sink: &ProgressSink,
        partial: &Path,
        staging: &Path,
    ) -> Result<(), ModelError> {
        use std::io::Write;
        let mut response = self
            .http
            .get(self.url(spec))
            .send()
            .await
            .map_err(|e| ModelError::Download(e.to_string()))?;
        if !response.status().is_success() {
            return Err(ModelError::Download(format!(
                "the server answered {}",
                response.status()
            )));
        }
        let expected = response.content_length();
        let total = expected.unwrap_or(spec.size_bytes());
        let mut file = fs::File::create(partial)?;
        let mut received = 0u64;
        let mut last = 0u64;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| ModelError::Download(e.to_string()))?
        {
            if cancel.load(Ordering::Relaxed) {
                return Err(ModelError::Cancelled);
            }
            file.write_all(&chunk)?;
            received += chunk.len() as u64;
            if received - last >= 256 * 1024 {
                last = received;
                sink(Progress {
                    id: spec.id.to_string(),
                    state: ProgressState::Downloading,
                    received,
                    total: total.max(received),
                    error: None,
                });
            }
        }
        file.flush()?;
        drop(file);
        if let Some(expected) = expected {
            if expected != received {
                return Err(ModelError::Download(format!(
                    "got {received} of {expected} bytes"
                )));
            }
        }
        if cancel.load(Ordering::Relaxed) {
            return Err(ModelError::Cancelled);
        }
        sink(Progress {
            id: spec.id.to_string(),
            state: ProgressState::Unpacking,
            received,
            total: received,
            error: None,
        });
        let archive = partial.to_path_buf();
        let target = staging.to_path_buf();
        let unpack = tokio::task::spawn_blocking(move || extract(&archive, &target))
            .await
            .map_err(|e| ModelError::Unpack(e.to_string()))?;
        let inner = unpack?;
        let final_dir = self.dir(spec.id);
        if final_dir.exists() {
            fs::remove_dir_all(&final_dir)?;
        }
        fs::rename(&inner, &final_dir)?;
        fs::write(final_dir.join(MARKER), spec.id)?;
        Ok(())
    }
}

pub fn extract(archive: &Path, target: &Path) -> Result<PathBuf, ModelError> {
    fs::create_dir_all(target)?;
    let file = fs::File::open(archive)?;
    let decoder = bzip2::read::BzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);
    tar.set_preserve_permissions(false);
    tar.set_unpack_xattrs(false);
    for entry in tar
        .entries()
        .map_err(|e| ModelError::Unpack(e.to_string()))?
    {
        let mut entry = entry.map_err(|e| ModelError::Unpack(e.to_string()))?;
        let unpacked = entry
            .unpack_in(target)
            .map_err(|e| ModelError::Unpack(e.to_string()))?;
        if !unpacked {
            return Err(ModelError::Unpack(
                "the archive contains an unsafe path".into(),
            ));
        }
    }
    let mut roots = fs::read_dir(target)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    if roots.len() == 1 && roots[0].is_dir() {
        Ok(roots.remove(0))
    } else {
        Ok(target.to_path_buf())
    }
}

fn dir_size(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| match entry.metadata() {
            Ok(meta) if meta.is_dir() => dir_size(&entry.path()),
            Ok(meta) => meta.len(),
            Err(_) => 0,
        })
        .sum()
}

pub fn find_file(
    dir: &Path,
    contains: &str,
    extension: &str,
    prefer_int8: bool,
) -> Option<PathBuf> {
    let mut matches: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        name.contains(contains) && name.ends_with(&format!(".{extension}"))
                    })
        })
        .collect();
    matches.sort();
    let is_int8 = |path: &PathBuf| {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.contains("int8"))
    };
    if prefer_int8 {
        if let Some(found) = matches.iter().find(|path| is_int8(path)) {
            return Some(found.clone());
        }
    } else if let Some(found) = matches.iter().find(|path| !is_int8(path)) {
        return Some(found.clone());
    }
    matches.into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "jarvis-models-{name}-{}-{}",
            std::process::id(),
            fastrand::u32(..)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (path, data) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *data).unwrap();
        }
        let raw = builder.into_inner().unwrap();
        let mut encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
        encoder.write_all(&raw).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn the_catalog_has_unique_ids_and_covers_every_kind() {
        let mut ids: Vec<&str> = CATALOG.iter().map(|s| s.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), CATALOG.len());
        for kind in [Kind::Stt, Kind::Tts, Kind::Wake] {
            assert!(CATALOG.iter().any(|s| s.kind == kind));
        }
        assert!(CATALOG
            .iter()
            .any(|s| s.family == Family::Whisper && !s.partials));
        assert!(CATALOG
            .iter()
            .any(|s| s.family == Family::StreamingTransducer && s.partials));
        assert!(CATALOG.iter().any(|s| s.family == Family::Piper));
        assert!(CATALOG.iter().any(|s| s.family == Family::Kokoro));
        assert!(CATALOG.iter().all(|s| s.size_mb > 0));
    }

    #[test]
    fn urls_point_at_the_sherpa_release_assets() {
        let spec = spec("piper-lessac").unwrap();
        assert_eq!(
            spec.url(),
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-lessac-medium-int8.tar.bz2"
        );
        assert!(self::spec("nope").is_none());
    }

    #[test]
    fn extraction_strips_the_single_top_folder() {
        let root = temp("strip");
        let bytes = archive(&[("model/tokens.txt", b"a"), ("model/sub/x.onnx", b"bb")]);
        let file = root.join("a.tar.bz2");
        fs::write(&file, bytes).unwrap();
        let inner = extract(&file, &root.join("out")).unwrap();
        assert!(inner.join("tokens.txt").is_file());
        assert!(inner.join("sub/x.onnx").is_file());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn extraction_rejects_paths_that_climb_out() {
        let root = temp("evil");
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        let data = b"x";
        header.set_size(1);
        header.set_mode(0o644);
        header.as_old_mut().name[..9].copy_from_slice(b"../escape");
        header.set_cksum();
        builder.append(&header, &data[..]).unwrap();
        let raw = builder.into_inner().unwrap();
        let mut encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
        encoder.write_all(&raw).unwrap();
        let file = root.join("evil.tar.bz2");
        fs::write(&file, encoder.finish().unwrap()).unwrap();
        let result = extract(&file, &root.join("out"));
        assert!(result.is_err());
        assert!(!root.join("escape").exists());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn finds_files_and_prefers_int8_when_asked() {
        let root = temp("find");
        for name in ["encoder.onnx", "encoder.int8.onnx", "tokens.txt"] {
            fs::write(root.join(name), b"x").unwrap();
        }
        let int8 = find_file(&root, "encoder", "onnx", true).unwrap();
        assert!(int8.to_string_lossy().contains("int8"));
        let full = find_file(&root, "encoder", "onnx", false).unwrap();
        assert!(!full.to_string_lossy().contains("int8"));
        assert!(find_file(&root, "decoder", "onnx", true).is_none());
        fs::remove_dir_all(root).ok();
    }

    async fn serve(body: Vec<u8>, slow: bool) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let body = body.clone();
                tokio::spawn(async move {
                    let mut buffer = [0u8; 2048];
                    let _ = stream.read(&mut buffer).await;
                    let head = format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(head.as_bytes()).await;
                    for chunk in body.chunks(64 * 1024) {
                        if stream.write_all(chunk).await.is_err() {
                            return;
                        }
                        if slow {
                            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                        }
                    }
                    let _ = stream.shutdown().await;
                });
            }
        });
        format!("http://{addr}")
    }

    fn collector() -> (ProgressSink, Arc<Mutex<Vec<Progress>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let inner = events.clone();
        (Arc::new(move |p| inner.lock().unwrap().push(p)), events)
    }

    #[tokio::test]
    async fn downloads_unpacks_and_marks_the_model_ready() {
        let payload: Vec<u8> = (0..400_000).map(|_| fastrand::u8(..)).collect();
        let bytes = archive(&[("m/tokens.txt", b"t"), ("m/big.onnx", &payload)]);
        let base = serve(bytes, false).await;
        let root = temp("dl");
        let store = ModelStore::new(root.clone(), reqwest::Client::new()).with_base(base);
        let (sink, events) = collector();
        store.download("piper-lessac", sink).await.unwrap();
        assert!(store.is_installed("piper-lessac"));
        assert!(store.dir("piper-lessac").join("tokens.txt").is_file());
        assert!(store.disk_bytes("piper-lessac") >= 400_000);
        let seen = events.lock().unwrap();
        assert!(seen.iter().any(|p| p.state == ProgressState::Downloading));
        assert!(seen.iter().any(|p| p.state == ProgressState::Unpacking));
        assert_eq!(seen.last().unwrap().state, ProgressState::Ready);
        assert!(!root.join("piper-lessac.partial").exists());
        drop(seen);
        store.remove("piper-lessac").unwrap();
        assert!(!store.is_installed("piper-lessac"));
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_cancelled_download_leaves_nothing_behind() {
        let payload: Vec<u8> = (0..3_000_000).map(|_| fastrand::u8(..)).collect();
        let bytes = archive(&[("m/big.onnx", &payload)]);
        let base = serve(bytes, true).await;
        let root = temp("cancel");
        let store = Arc::new(ModelStore::new(root.clone(), reqwest::Client::new()).with_base(base));
        let (sink, events) = collector();
        let worker = store.clone();
        let task = tokio::spawn(async move { worker.download("piper-ryan", sink).await });
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(store.is_downloading("piper-ryan"));
        store.cancel("piper-ryan");
        let result = task.await.unwrap();
        assert!(matches!(result, Err(ModelError::Cancelled)));
        assert!(!store.is_installed("piper-ryan"));
        assert!(!root.join("piper-ryan.partial").exists());
        assert_eq!(
            events.lock().unwrap().last().unwrap().state,
            ProgressState::Cancelled
        );
        assert!(!store.is_downloading("piper-ryan"));
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_server_error_is_reported_as_a_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buffer = [0u8; 1024];
                let _ = stream.read(&mut buffer).await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                    )
                    .await;
            }
        });
        let root = temp("404");
        let store = ModelStore::new(root.clone(), reqwest::Client::new())
            .with_base(format!("http://{addr}"));
        let (sink, events) = collector();
        let error = store.download("kokoro-en", sink).await.unwrap_err();
        assert!(error.to_string().contains("404"));
        let last = events.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.state, ProgressState::Failed);
        assert!(!store.is_installed("kokoro-en"));
        assert!(matches!(
            store.download("missing", Arc::new(|_| {})).await,
            Err(ModelError::Unknown)
        ));
        fs::remove_dir_all(root).ok();
    }
}
