use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::lang::Lang;

pub const MULTI_TTS: &str = "kokoro-multi-fp32";
pub const DEFAULT_ENGLISH_VOICE: &str = "bm_george";
pub const DEFAULT_SPANISH_VOICE: &str = "em_alex";

pub const KOKORO_MULTI_VOICES: &[&str] = &[
    "af_alloy",
    "af_aoede",
    "af_bella",
    "af_heart",
    "af_jessica",
    "af_kore",
    "af_nicole",
    "af_nova",
    "af_river",
    "af_sarah",
    "af_sky",
    "am_adam",
    "am_echo",
    "am_eric",
    "am_fenrir",
    "am_liam",
    "am_michael",
    "am_onyx",
    "am_puck",
    "am_santa",
    "bf_alice",
    "bf_emma",
    "bf_isabella",
    "bf_lily",
    "bm_daniel",
    "bm_fable",
    "bm_george",
    "bm_lewis",
    "ef_dora",
    "em_alex",
    "ff_siwis",
    "hf_alpha",
    "hf_beta",
    "hm_omega",
    "hm_psi",
    "if_sara",
    "im_nicola",
    "jf_alpha",
    "jf_gongitsune",
    "jf_nezumi",
    "jf_tebukuro",
    "jm_kumo",
    "pf_dora",
    "pm_alex",
    "pm_santa",
    "zf_xiaobei",
    "zf_xiaoni",
    "zf_xiaoxiao",
    "zf_xiaoyi",
    "zm_yunjian",
    "zm_yunxi",
    "zm_yunxia",
    "zm_yunyang",
    "em_santa",
];

pub const RELEASES: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const MARKER: &str = ".ready";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Stt,
    Tts,
    Wake,
    Runtime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Family {
    StreamingTransducer,
    Whisper,
    Piper,
    Kokoro,
    Keywords,
    OpenWakeWord,
    GpuRuntime,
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
    pub size_bytes: u64,
    #[serde(skip)]
    pub sha256: &'static str,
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
        size_bytes: 107569151,
        sha256: "753a5362538539212442efbfb8dd5748db82e35e7deaec5330f49c56e81e40fd",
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
        size_bytes: 118071777,
        sha256: "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd",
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
        size_bytes: 208576005,
        sha256: "475bc7052ce299c007f6d5d5407ba8601f819a2867f6eecee510ed17df581542",
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "whisper-tiny",
        kind: Kind::Stt,
        family: Family::Whisper,
        label: "Whisper tiny (English and Spanish)",
        detail: "Small and quick. Tells English from Spanish by itself. Text appears when you stop speaking.",
        tag: "asr-models",
        archive: "sherpa-onnx-whisper-tiny",
        size_bytes: 116204861,
        sha256: "c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1",
        languages: &["en", "es"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "whisper-base",
        kind: Kind::Stt,
        family: Family::Whisper,
        label: "Whisper base (English and Spanish)",
        detail: "More accurate than tiny and still quick. Tells English from Spanish by itself.",
        tag: "asr-models",
        archive: "sherpa-onnx-whisper-base",
        size_bytes: 207557382,
        sha256: "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de",
        languages: &["en", "es"],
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
        size_bytes: 20969179,
        sha256: "f1c6d0295cf16087b05f80fdca5b44daca5cd78e2c425d419a42ba34929805f9",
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
        size_bytes: 21083446,
        sha256: "376eb489d42e98cb49f0e13a633e8d88580bd247ed8aacc298a733210404f771",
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
        size_bytes: 21103831,
        sha256: "f0b2526c9600657141ccbbe412f6159dceedab5bab4ba4e8857d9443acb50de4",
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "kokoro-en",
        kind: Kind::Tts,
        family: Family::Kokoro,
        label: "Kokoro compact (English, 11 voices)",
        detail: "Small download, but slow on most computers. Prefer Kokoro fast.",
        tag: "tts-models",
        archive: "kokoro-int8-en-v0_19",
        size_bytes: 103248205,
        sha256: "c9f0dd393615805b0bab050c340834d5e684e732aec91c0e860cd30e982c08bd",
        languages: &["en"],
        partials: false,
        voices: &[
            "Default", "Bella", "Nicole", "Sarah", "Sky", "Adam", "Michael", "Emma", "Isabella",
            "George", "Lewis",
        ],
    },
    Spec {
        id: "kokoro-en-fp32",
        kind: Kind::Tts,
        family: Family::Kokoro,
        label: "Kokoro fast (English, 11 voices)",
        detail: "Full precision. Several times faster than the compact one, and the one to use on a GPU.",
        tag: "tts-models",
        archive: "kokoro-en-v0_19",
        size_bytes: 319625534,
        sha256: "912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7",
        languages: &["en"],
        partials: false,
        voices: &[
            "Default", "Bella", "Nicole", "Sarah", "Sky", "Adam", "Michael", "Emma", "Isabella",
            "George", "Lewis",
        ],
    },
    Spec {
        id: MULTI_TTS,
        kind: Kind::Tts,
        family: Family::Kokoro,
        label: "Kokoro multilingual (English and Spanish, 54 voices)",
        detail: "Full precision, fast on a GPU. Speaks English with George and Spanish with Alex, picking the voice for the language of each reply.",
        tag: "tts-models",
        archive: "kokoro-multi-lang-v1_0",
        size_bytes: 349894751,
        sha256: "554078e536e7f426be00f3bda601307dbc26b3baa3607af962abe61fe167c25c",
        languages: &["en", "es"],
        partials: false,
        voices: KOKORO_MULTI_VOICES,
    },
    Spec {
        id: "gpu-cuda13",
        kind: Kind::Runtime,
        family: Family::GpuRuntime,
        label: "GPU speech runtime (NVIDIA, CUDA 13)",
        detail: "Runs the voice on an NVIDIA graphics card. Needs the NVIDIA driver, CUDA 13 and cuDNN 9 installed on this computer.",
        tag: "v1.13.8",
        archive: "sherpa-onnx-v1.13.8-cuda-13.x-cudnn-9.x-onnxruntime1.28.2-linux-x64-gpu",
        size_bytes: 254858007,
        sha256: "7eddaee14a42d143ec995ed68e9ec3623dd6ca9d22076139d4c0879c3121c819",
        languages: &[],
        partials: false,
        voices: &[],
    },
    Spec {
        id: "kws-zipformer",
        kind: Kind::Wake,
        family: Family::Keywords,
        label: "Wake word model",
        detail: "Listens for your wake phrase on this computer. Nothing leaves it.",
        tag: "kws-models",
        archive: "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01",
        size_bytes: 17626723,
        sha256: "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a",
        languages: &["en"],
        partials: false,
        voices: &[],
    },
    Spec {
        id: OWW_ID,
        kind: Kind::Wake,
        family: Family::OpenWakeWord,
        label: "Hey Jarvis detector",
        detail: "Neural wake word detector, much more accurate than the phrase spotter. Runs on this computer. openWakeWord, CC BY-NC-SA 4.0, for personal use.",
        tag: "v0.5.1",
        archive: "openwakeword",
        size_bytes: 3685906,
        sha256: "94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb",
        languages: &["en", "es"],
        partials: false,
        voices: &[],
    },
];

pub const OWW_ID: &str = "oww-hey-jarvis";
pub const OWW_RELEASE: &str = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1";

pub struct BundleFile {
    pub name: &'static str,
    pub size_bytes: u64,
    pub sha256: &'static str,
}

pub const OWW_FILES: &[BundleFile] = &[
    BundleFile {
        name: "melspectrogram.onnx",
        size_bytes: 1087958,
        sha256: "ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f",
    },
    BundleFile {
        name: "embedding_model.onnx",
        size_bytes: 1326578,
        sha256: "70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f",
    },
    BundleFile {
        name: "hey_jarvis_v0.1.onnx",
        size_bytes: 1271370,
        sha256: "94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb",
    },
];

pub fn spec(id: &str) -> Option<&'static Spec> {
    CATALOG.iter().find(|spec| spec.id == id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Voicing {
    EnUs,
    EnGb,
    Es,
}

impl Voicing {
    pub fn espeak(self) -> &'static str {
        match self {
            Voicing::EnUs => "en-us",
            Voicing::EnGb => "en-gb-x-rp",
            Voicing::Es => "es",
        }
    }

    pub fn lexicon(self, dir: &Path) -> Option<String> {
        let name = match self {
            Voicing::EnUs => "lexicon-us-en.txt",
            Voicing::EnGb => "lexicon-gb-en.txt",
            Voicing::Es => return None,
        };
        let path = dir.join(name);
        path.is_file().then(|| path.to_string_lossy().into_owned())
    }
}

pub fn voicing(lang: Lang, voice: &str) -> Voicing {
    match lang {
        Lang::Es => Voicing::Es,
        Lang::En if voice.starts_with('b') => Voicing::EnGb,
        Lang::En => Voicing::EnUs,
    }
}

pub fn voice_sid(spec: &Spec, name: &str) -> Option<i32> {
    spec.voices
        .iter()
        .position(|voice| voice.eq_ignore_ascii_case(name))
        .map(|index| index as i32)
}

impl Spec {
    pub fn url(&self) -> String {
        format!("{RELEASES}/{}/{}.tar.bz2", self.tag, self.archive)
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
    #[error("the download is corrupt: {0}")]
    Integrity(String),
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

#[derive(Debug, Clone)]
struct Pin {
    size_bytes: u64,
    sha256: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub type ProgressSink = Arc<dyn Fn(Progress) + Send + Sync>;

#[derive(Debug, Clone)]
struct BundlePin {
    name: String,
    size_bytes: u64,
    sha256: String,
}

pub struct ModelStore {
    root: PathBuf,
    http: reqwest::Client,
    base: Option<String>,
    pin: Option<Pin>,
    bundle: Option<Vec<BundlePin>>,
    active: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl ModelStore {
    pub fn new(root: PathBuf, http: reqwest::Client) -> Self {
        Self {
            root,
            http,
            base: None,
            pin: None,
            bundle: None,
            active: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub fn with_base(mut self, base: String) -> Self {
        self.base = Some(base);
        self
    }

    #[cfg(test)]
    pub fn with_pin(mut self, size_bytes: u64, sha256: String) -> Self {
        self.pin = Some(Pin { size_bytes, sha256 });
        self
    }

    #[cfg(test)]
    pub fn with_bundle(mut self, files: Vec<(String, u64, String)>) -> Self {
        self.bundle = Some(
            files
                .into_iter()
                .map(|(name, size_bytes, sha256)| BundlePin {
                    name,
                    size_bytes,
                    sha256,
                })
                .collect(),
        );
        self
    }

    fn bundle_pins(&self) -> Vec<BundlePin> {
        self.bundle.clone().unwrap_or_else(|| {
            OWW_FILES
                .iter()
                .map(|file| BundlePin {
                    name: file.name.to_string(),
                    size_bytes: file.size_bytes,
                    sha256: file.sha256.to_string(),
                })
                .collect()
        })
    }

    fn pin(&self, spec: &Spec) -> Pin {
        self.pin.clone().unwrap_or_else(|| Pin {
            size_bytes: spec.size_bytes,
            sha256: spec.sha256.to_string(),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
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
                received: spec.size_bytes,
                total: spec.size_bytes,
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
        if spec.family == Family::OpenWakeWord {
            return self.fetch_bundle(spec, cancel, sink, staging).await;
        }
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
        let pin = self.pin(spec);
        let expected = response.content_length();
        if let Some(announced) = expected {
            if announced != pin.size_bytes {
                return Err(ModelError::Integrity(format!(
                    "expected {} bytes but the server announced {announced}",
                    pin.size_bytes
                )));
            }
        }
        let total = pin.size_bytes;
        let mut file = fs::File::create(partial)?;
        let mut hasher = Sha256::new();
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
            received += chunk.len() as u64;
            if received > pin.size_bytes {
                return Err(ModelError::Integrity(format!(
                    "more than the expected {} bytes arrived",
                    pin.size_bytes
                )));
            }
            hasher.update(&chunk);
            file.write_all(&chunk)?;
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
        if received != pin.size_bytes {
            return Err(ModelError::Download(format!(
                "got {received} of {} bytes",
                pin.size_bytes
            )));
        }
        let digest = hex(&hasher.finalize());
        if !digest.eq_ignore_ascii_case(&pin.sha256) {
            return Err(ModelError::Integrity(
                "the SHA-256 checksum does not match".into(),
            ));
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
        let runtime = spec.family == Family::GpuRuntime;
        let unpack = tokio::task::spawn_blocking(move || {
            if runtime {
                extract_with(&archive, &target, &runtime_member)
            } else {
                extract(&archive, &target)
            }
        })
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

impl ModelStore {
    async fn fetch_bundle(
        &self,
        spec: &Spec,
        cancel: &AtomicBool,
        sink: &ProgressSink,
        staging: &Path,
    ) -> Result<(), ModelError> {
        use std::io::Write;
        let pins = self.bundle_pins();
        let total: u64 = pins.iter().map(|pin| pin.size_bytes).sum();
        fs::create_dir_all(staging)?;
        let mut done = 0u64;
        for pin in &pins {
            let base = self.base.as_deref().unwrap_or(OWW_RELEASE);
            let mut response = self
                .http
                .get(format!("{base}/{}", pin.name))
                .send()
                .await
                .map_err(|e| ModelError::Download(e.to_string()))?;
            if !response.status().is_success() {
                return Err(ModelError::Download(format!(
                    "the server answered {}",
                    response.status()
                )));
            }
            let mut file = fs::File::create(staging.join(&pin.name))?;
            let mut hasher = Sha256::new();
            let mut received = 0u64;
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|e| ModelError::Download(e.to_string()))?
            {
                if cancel.load(Ordering::Relaxed) {
                    return Err(ModelError::Cancelled);
                }
                received += chunk.len() as u64;
                if received > pin.size_bytes {
                    return Err(ModelError::Integrity(format!(
                        "more than the expected {} bytes arrived for {}",
                        pin.size_bytes, pin.name
                    )));
                }
                hasher.update(&chunk);
                file.write_all(&chunk)?;
                sink(Progress {
                    id: spec.id.to_string(),
                    state: ProgressState::Downloading,
                    received: done + received,
                    total,
                    error: None,
                });
            }
            file.flush()?;
            drop(file);
            if received != pin.size_bytes {
                return Err(ModelError::Download(format!(
                    "got {received} of {} bytes for {}",
                    pin.size_bytes, pin.name
                )));
            }
            if !hex(&hasher.finalize()).eq_ignore_ascii_case(&pin.sha256) {
                return Err(ModelError::Integrity(format!(
                    "the SHA-256 checksum of {} does not match",
                    pin.name
                )));
            }
            done += received;
        }
        let final_dir = self.dir(spec.id);
        if final_dir.exists() {
            fs::remove_dir_all(&final_dir)?;
        }
        fs::rename(staging, &final_dir)?;
        fs::write(final_dir.join(MARKER), spec.id)?;
        Ok(())
    }
}

pub fn extract(archive: &Path, target: &Path) -> Result<PathBuf, ModelError> {
    extract_with(archive, target, &|_| true)
}

fn runtime_member(path: &Path) -> bool {
    let parts: Vec<_> = path.components().collect();
    parts.len() == 3
        && parts[1].as_os_str() == "lib"
        && parts[2]
            .as_os_str()
            .to_str()
            .is_some_and(super::gpu::wanted_file)
}

pub fn extract_with(
    archive: &Path,
    target: &Path,
    keep: &dyn Fn(&Path) -> bool,
) -> Result<PathBuf, ModelError> {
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
        let member = entry
            .path()
            .map_err(|e| ModelError::Unpack(e.to_string()))?
            .into_owned();
        if !keep(&member) {
            continue;
        }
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
        for kind in [Kind::Stt, Kind::Tts, Kind::Wake, Kind::Runtime] {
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
        assert!(CATALOG.iter().all(|s| s.size_bytes > 0));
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
    fn the_gpu_runtime_unpacks_only_its_libraries() {
        let root = temp("runtime");
        let bytes = archive(&[
            ("pack/lib/libonnxruntime.so", b"a"),
            ("pack/lib/libonnxruntime_providers_cuda.so", b"b"),
            ("pack/lib/libonnxruntime_providers_tensorrt.so", b"c"),
            ("pack/bin/sherpa-onnx", b"d"),
            ("pack/include/x.h", b"e"),
        ]);
        let file = root.join("a.tar.bz2");
        fs::write(&file, bytes).unwrap();
        let inner = extract_with(&file, &root.join("out"), &runtime_member).unwrap();
        assert!(inner.join("lib/libonnxruntime.so").is_file());
        assert!(inner.join("lib/libonnxruntime_providers_cuda.so").is_file());
        assert!(!inner
            .join("lib/libonnxruntime_providers_tensorrt.so")
            .exists());
        assert!(!inner.join("bin").exists());
        assert!(!inner.join("include").exists());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn the_runtime_and_fast_voice_are_in_the_catalog() {
        let runtime = spec("gpu-cuda13").unwrap();
        assert_eq!(runtime.kind, Kind::Runtime);
        assert!(runtime.url().ends_with("linux-x64-gpu.tar.bz2"));
        let fast = spec("kokoro-en-fp32").unwrap();
        assert_eq!(fast.family, Family::Kokoro);
        assert_eq!(fast.archive, "kokoro-en-v0_19");
    }

    #[test]
    fn the_multilingual_voice_and_whisper_models_are_pinned() {
        let multi = spec(MULTI_TTS).unwrap();
        assert_eq!(multi.family, Family::Kokoro);
        assert_eq!(multi.archive, "kokoro-multi-lang-v1_0");
        assert_eq!(multi.size_bytes, 349894751);
        assert_eq!(
            multi.sha256,
            "554078e536e7f426be00f3bda601307dbc26b3baa3607af962abe61fe167c25c"
        );
        assert!(multi
            .url()
            .ends_with("/tts-models/kokoro-multi-lang-v1_0.tar.bz2"));
        assert_eq!(multi.languages, &["en", "es"]);
        for id in ["whisper-tiny", "whisper-base"] {
            let whisper = spec(id).unwrap();
            assert_eq!(whisper.family, Family::Whisper);
            assert_eq!(whisper.languages, &["en", "es"]);
            assert!(whisper.url().contains("/asr-models/sherpa-onnx-whisper-"));
        }
    }

    #[test]
    fn voice_names_map_to_kokoro_speaker_ids() {
        let multi = spec(MULTI_TTS).unwrap();
        assert_eq!(KOKORO_MULTI_VOICES.len(), 54);
        assert_eq!(voice_sid(multi, DEFAULT_ENGLISH_VOICE), Some(26));
        assert_eq!(voice_sid(multi, DEFAULT_SPANISH_VOICE), Some(29));
        assert_eq!(voice_sid(multi, "ef_dora"), Some(28));
        assert_eq!(voice_sid(multi, "em_santa"), Some(53));
        assert_eq!(voice_sid(multi, "EM_ALEX"), Some(29));
        assert_eq!(voice_sid(multi, "nobody"), None);
    }

    #[test]
    fn the_voicing_follows_the_language_and_the_voice_accent() {
        assert_eq!(voicing(Lang::Es, "em_alex"), Voicing::Es);
        assert_eq!(voicing(Lang::En, "bm_george"), Voicing::EnGb);
        assert_eq!(voicing(Lang::En, "am_adam"), Voicing::EnUs);
        assert_eq!(Voicing::Es.espeak(), "es");
        assert_eq!(Voicing::EnGb.espeak(), "en-gb-x-rp");
        assert_eq!(Voicing::EnUs.espeak(), "en-us");
        let root = temp("voicing");
        fs::write(root.join("lexicon-gb-en.txt"), "x").unwrap();
        assert!(Voicing::EnGb
            .lexicon(&root)
            .unwrap()
            .ends_with("lexicon-gb-en.txt"));
        assert!(Voicing::EnUs.lexicon(&root).is_none());
        assert!(Voicing::Es.lexicon(&root).is_none());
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

    fn digest(bytes: &[u8]) -> String {
        hex(&Sha256::digest(bytes))
    }

    fn pinned(root: &Path, base: String, bytes: &[u8]) -> ModelStore {
        ModelStore::new(root.to_path_buf(), reqwest::Client::new())
            .with_base(base)
            .with_pin(bytes.len() as u64, digest(bytes))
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
        let base = serve(bytes.clone(), false).await;
        let root = temp("dl");
        let store = pinned(&root, base, &bytes);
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
    async fn the_wake_word_bundle_downloads_each_file_and_marks_it_ready() {
        let bytes: Vec<u8> = (0..50_000).map(|_| fastrand::u8(..)).collect();
        let base = serve(bytes.clone(), false).await;
        let root = temp("bundle");
        let files = OWW_FILES
            .iter()
            .map(|f| (f.name.to_string(), bytes.len() as u64, digest(&bytes)))
            .collect();
        let store = ModelStore::new(root.clone(), reqwest::Client::new())
            .with_base(base)
            .with_bundle(files);
        let (sink, events) = collector();
        store.download(OWW_ID, sink).await.unwrap();
        assert!(store.is_installed(OWW_ID));
        for file in OWW_FILES {
            assert!(store.dir(OWW_ID).join(file.name).is_file());
        }
        let seen = events.lock().unwrap();
        assert_eq!(seen.last().unwrap().state, ProgressState::Ready);
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_wake_word_file_with_the_wrong_checksum_is_refused() {
        let bytes: Vec<u8> = (0..20_000).map(|_| fastrand::u8(..)).collect();
        let base = serve(bytes.clone(), false).await;
        let root = temp("bundle-bad");
        let files = OWW_FILES
            .iter()
            .map(|f| (f.name.to_string(), bytes.len() as u64, "0".repeat(64)))
            .collect();
        let store = ModelStore::new(root.clone(), reqwest::Client::new())
            .with_base(base)
            .with_bundle(files);
        let (sink, _) = collector();
        let error = store.download(OWW_ID, sink).await.unwrap_err();
        assert!(matches!(error, ModelError::Integrity(_)));
        assert!(!store.is_installed(OWW_ID));
        assert!(!store.dir(OWW_ID).exists());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn the_wake_word_bundle_is_pinned_and_sums_to_the_catalog_size() {
        let spec = spec(OWW_ID).unwrap();
        assert_eq!(spec.kind, Kind::Wake);
        assert_eq!(
            OWW_FILES.iter().map(|f| f.size_bytes).sum::<u64>(),
            spec.size_bytes
        );
        for file in OWW_FILES {
            assert_eq!(file.sha256.len(), 64, "{}", file.name);
        }
        assert!(OWW_RELEASE.starts_with("https://github.com/dscripka/openWakeWord/"));
    }

    #[tokio::test]
    async fn a_cancelled_download_leaves_nothing_behind() {
        let payload: Vec<u8> = (0..3_000_000).map(|_| fastrand::u8(..)).collect();
        let bytes = archive(&[("m/big.onnx", &payload)]);
        let base = serve(bytes.clone(), true).await;
        let root = temp("cancel");
        let store = Arc::new(pinned(&root, base, &bytes));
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
    fn assert_clean(root: &Path, store: &ModelStore, id: &str) {
        assert!(!store.is_installed(id));
        assert!(!store.dir(id).exists());
        assert!(!root.join(format!("{id}.partial")).exists());
        assert!(!root.join(format!("{id}.staging")).exists());
    }

    #[test]
    fn every_catalog_entry_pins_a_sha256_and_an_exact_size() {
        for spec in CATALOG {
            assert_eq!(spec.sha256.len(), 64, "{}", spec.id);
            assert!(
                spec.sha256
                    .chars()
                    .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
                "{}",
                spec.id
            );
            assert!(spec.size_bytes > 1_000_000, "{}", spec.id);
            assert_ne!(spec.size_bytes % 1_000_000, 0, "{}", spec.id);
        }
        let mut hashes: Vec<&str> = CATALOG.iter().map(|s| s.sha256).collect();
        hashes.sort();
        hashes.dedup();
        assert_eq!(hashes.len(), CATALOG.len());
    }

    #[test]
    fn hex_encodes_a_known_digest() {
        assert_eq!(
            digest(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[tokio::test]
    async fn a_matching_checksum_installs_the_model() {
        let bytes = archive(&[("m/tokens.txt", b"t"), ("m/a.onnx", b"abc")]);
        let base = serve(bytes.clone(), false).await;
        let root = temp("sha-ok");
        let store = pinned(&root, base, &bytes);
        store
            .download("piper-alan", Arc::new(|_| {}))
            .await
            .unwrap();
        assert!(store.is_installed("piper-alan"));
        assert!(!root.join("piper-alan.partial").exists());
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_checksum_mismatch_is_rejected_and_cleaned_up() {
        let bytes = archive(&[("m/tokens.txt", b"t"), ("m/a.onnx", b"abc")]);
        let base = serve(bytes.clone(), false).await;
        let root = temp("sha-bad");
        let store = ModelStore::new(root.clone(), reqwest::Client::new())
            .with_base(base)
            .with_pin(bytes.len() as u64, digest(b"something else"));
        let (sink, events) = collector();
        let error = store.download("piper-alan", sink).await.unwrap_err();
        assert!(matches!(error, ModelError::Integrity(_)), "{error}");
        assert!(error.to_string().contains("SHA-256"));
        assert_clean(&root, &store, "piper-alan");
        let last = events.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.state, ProgressState::Failed);
        assert!(!events
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.state == ProgressState::Unpacking));
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn the_real_pins_reject_an_unrelated_archive() {
        let bytes = archive(&[("m/tokens.txt", b"t")]);
        let base = serve(bytes, false).await;
        let root = temp("sha-real");
        let store = ModelStore::new(root.clone(), reqwest::Client::new()).with_base(base);
        let error = store.download("kws-zipformer", Arc::new(|_| {})).await;
        assert!(error.is_err());
        assert_clean(&root, &store, "kws-zipformer");
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_truncated_download_is_rejected_and_the_partial_file_removed() {
        let bytes = archive(&[("m/big.onnx", &vec![7u8; 300_000])]);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let announced = bytes.len();
        let cut = bytes[..bytes.len() / 2].to_vec();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let cut = cut.clone();
                tokio::spawn(async move {
                    let mut buffer = [0u8; 2048];
                    let _ = stream.read(&mut buffer).await;
                    let head = format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {announced}\r\nconnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(head.as_bytes()).await;
                    let _ = stream.write_all(&cut).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        let root = temp("sha-cut");
        let store = pinned(&root, format!("http://{addr}"), &bytes);
        let error = store
            .download("piper-ryan", Arc::new(|_| {}))
            .await
            .unwrap_err();
        assert!(matches!(error, ModelError::Download(_)), "{error}");
        assert_clean(&root, &store, "piper-ryan");
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_short_but_complete_looking_file_fails_the_size_pin() {
        let bytes = archive(&[("m/a.onnx", b"abc")]);
        let base = serve(bytes.clone(), false).await;
        let root = temp("sha-size");
        let store = ModelStore::new(root.clone(), reqwest::Client::new())
            .with_base(base)
            .with_pin(bytes.len() as u64 + 10, digest(&bytes));
        let error = store
            .download("piper-lessac", Arc::new(|_| {}))
            .await
            .unwrap_err();
        assert!(matches!(error, ModelError::Integrity(_)), "{error}");
        assert_clean(&root, &store, "piper-lessac");
        fs::remove_dir_all(root).ok();
    }

    #[tokio::test]
    async fn a_failed_check_keeps_an_earlier_good_install() {
        let good = archive(&[("m/tokens.txt", b"good")]);
        let base = serve(good.clone(), false).await;
        let root = temp("sha-keep");
        let store = pinned(&root, base, &good);
        store
            .download("piper-alan", Arc::new(|_| {}))
            .await
            .unwrap();
        let bad = archive(&[("m/tokens.txt", b"evil")]);
        let evil = serve(bad.clone(), false).await;
        let store = ModelStore::new(root.clone(), reqwest::Client::new())
            .with_base(evil)
            .with_pin(bad.len() as u64, digest(&good));
        assert!(store
            .download("piper-alan", Arc::new(|_| {}))
            .await
            .is_err());
        assert!(store.is_installed("piper-alan"));
        assert_eq!(
            fs::read(store.dir("piper-alan").join("tokens.txt")).unwrap(),
            b"good"
        );
        fs::remove_dir_all(root).ok();
    }
}
