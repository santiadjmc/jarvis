use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sherpa_onnx::{
    GenerationConfig, KeywordSpotter, KeywordSpotterConfig, OfflineRecognizer,
    OfflineRecognizerConfig, OfflineTts, OfflineTtsConfig, OfflineTtsKokoroModelConfig,
    OfflineTtsModelConfig, OfflineTtsVitsModelConfig, OnlineRecognizer, OnlineRecognizerConfig,
    OnlineStream,
};

use super::lang::{self, Lang};
use super::models::{find_file, Family, Spec, Voicing};
use super::pcm::{i16_to_f32, TARGET_RATE};
use super::settings::SpeechDevice;

fn path_string(path: &Path) -> Option<String> {
    path.to_str().map(str::to_string)
}

fn need(dir: &Path, contains: &str, extension: &str, int8: bool) -> Result<String, String> {
    find_file(dir, contains, extension, int8)
        .and_then(|path| path_string(&path))
        .ok_or_else(|| format!("the model is missing its {contains} file"))
}

fn threads() -> i32 {
    std::thread::available_parallelism()
        .map(|n| (n.get() / 2).clamp(1, 4) as i32)
        .unwrap_or(2)
}

pub fn tidy(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_lowercase) {
        return trimmed.to_string();
    }
    let mut out = String::with_capacity(trimmed.len());
    for (index, word) in trimmed.to_lowercase().split_whitespace().enumerate() {
        if index > 0 {
            out.push(' ');
        }
        let pronoun = word == "i" || word.starts_with("i'");
        let mut chars = word.chars();
        match chars.next() {
            Some(first) if index == 0 || pronoun => {
                out.extend(first.to_uppercase());
                out.push_str(chars.as_str());
            }
            _ => out.push_str(word),
        }
    }
    out
}

pub trait Transcribe: Send {
    fn push(&mut self, samples: &[i16]) -> Option<String>;
    fn finish(&mut self) -> Result<String, String>;
    fn language(&self) -> Option<Lang> {
        None
    }
}

pub struct AutoWhisper {
    auto: Arc<OfflineRecognizer>,
    dir: PathBuf,
    forced: Mutex<HashMap<Lang, Arc<OfflineRecognizer>>>,
}

#[derive(Clone)]
pub enum SttEngine {
    Streaming(Arc<OnlineRecognizer>),
    Offline(Arc<OfflineRecognizer>, Option<Lang>),
    Auto(Arc<AutoWhisper>),
}

fn whisper_recognizer(dir: &Path, language: &str) -> Result<OfflineRecognizer, String> {
    let mut config = OfflineRecognizerConfig::default();
    config.model_config.whisper.encoder = Some(need(dir, "encoder", "onnx", true)?);
    config.model_config.whisper.decoder = Some(need(dir, "decoder", "onnx", true)?);
    config.model_config.whisper.language = Some(language.to_string());
    config.model_config.whisper.task = Some("transcribe".into());
    config.model_config.whisper.tail_paddings = 300;
    config.model_config.tokens = Some(need(dir, "tokens", "txt", false)?);
    config.model_config.num_threads = threads();
    config.decoding_method = Some("greedy_search".into());
    OfflineRecognizer::create(&config)
        .ok_or_else(|| "the speech model could not be loaded".to_string())
}

fn decode(recognizer: &OfflineRecognizer, samples: &[f32]) -> String {
    let stream = recognizer.create_stream();
    stream.accept_waveform(TARGET_RATE as i32, samples);
    recognizer.decode(&stream);
    stream
        .get_result()
        .map(|r| r.text.trim().to_string())
        .unwrap_or_default()
}

impl AutoWhisper {
    fn forced(&self, lang: Lang) -> Result<Arc<OfflineRecognizer>, String> {
        let mut map = self.forced.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(found) = map.get(&lang) {
            return Ok(found.clone());
        }
        let built = Arc::new(whisper_recognizer(&self.dir, lang.code())?);
        map.insert(lang, built.clone());
        Ok(built)
    }

    fn redo(&self, samples: &[f32], previous: Lang) -> Option<(String, Lang)> {
        let mut best: Option<(String, Lang, usize)> = None;
        for candidate in Lang::ALL {
            let Ok(recognizer) = self.forced(candidate) else {
                continue;
            };
            let text = decode(&recognizer, samples);
            let score = lang::score(&text, candidate);
            let better = match &best {
                None => true,
                Some((_, held, held_score)) => {
                    score > *held_score
                        || (score == *held_score && candidate == previous && *held != previous)
                }
            };
            if better {
                best = Some((text, candidate, score));
            }
        }
        best.map(|(text, language, _)| (text, language))
    }
}

pub fn load_stt(spec: &Spec, dir: &Path, language: Option<&str>) -> Result<SttEngine, String> {
    let tokens = need(dir, "tokens", "txt", false)?;
    match spec.family {
        Family::StreamingTransducer => {
            let mut config = OnlineRecognizerConfig::default();
            config.model_config.transducer.encoder = Some(need(dir, "encoder", "onnx", true)?);
            config.model_config.transducer.decoder = Some(need(dir, "decoder", "onnx", false)?);
            config.model_config.transducer.joiner = Some(need(dir, "joiner", "onnx", true)?);
            config.model_config.tokens = Some(tokens);
            config.model_config.num_threads = threads();
            config.decoding_method = Some("greedy_search".into());
            config.enable_endpoint = false;
            OnlineRecognizer::create(&config)
                .map(|r| SttEngine::Streaming(Arc::new(r)))
                .ok_or_else(|| "the speech model could not be loaded".to_string())
        }
        Family::Whisper => {
            let forced = language.and_then(Lang::parse);
            let multilingual = spec.languages.len() > 1;
            if multilingual && forced.is_none() {
                return Ok(SttEngine::Auto(Arc::new(AutoWhisper {
                    auto: Arc::new(whisper_recognizer(dir, "")?),
                    dir: dir.to_path_buf(),
                    forced: Mutex::new(HashMap::new()),
                })));
            }
            let code = forced.map_or("en", Lang::code);
            whisper_recognizer(dir, code).map(|r| SttEngine::Offline(Arc::new(r), forced))
        }
        _ => Err("that is not a speech to text model".into()),
    }
}

impl SttEngine {
    pub fn session(&self, previous: Lang) -> Box<dyn Transcribe> {
        match self {
            Self::Streaming(recognizer) => Box::new(StreamingSession {
                stream: recognizer.create_stream(),
                recognizer: recognizer.clone(),
                last: String::new(),
            }),
            Self::Offline(recognizer, forced) => Box::new(OfflineSession {
                recognizer: recognizer.clone(),
                auto: None,
                previous,
                language: *forced,
                samples: Vec::new(),
            }),
            Self::Auto(auto) => Box::new(OfflineSession {
                recognizer: auto.auto.clone(),
                auto: Some(auto.clone()),
                previous,
                language: None,
                samples: Vec::new(),
            }),
        }
    }
}

struct StreamingSession {
    recognizer: Arc<OnlineRecognizer>,
    stream: OnlineStream,
    last: String,
}

impl StreamingSession {
    fn drain(&self) {
        while self.recognizer.is_ready(&self.stream) {
            self.recognizer.decode(&self.stream);
        }
    }

    fn text(&self) -> String {
        self.recognizer
            .get_result(&self.stream)
            .map(|r| tidy(&r.text))
            .unwrap_or_default()
    }
}

impl Transcribe for StreamingSession {
    fn push(&mut self, samples: &[i16]) -> Option<String> {
        self.stream
            .accept_waveform(TARGET_RATE as i32, &i16_to_f32(samples));
        self.drain();
        let text = self.text();
        if text != self.last && !text.is_empty() {
            self.last = text.clone();
            Some(text)
        } else {
            None
        }
    }

    fn finish(&mut self) -> Result<String, String> {
        let tail = vec![0.0f32; (TARGET_RATE as usize) * 4 / 10];
        self.stream.accept_waveform(TARGET_RATE as i32, &tail);
        self.stream.input_finished();
        self.drain();
        Ok(self.text())
    }
}

struct OfflineSession {
    recognizer: Arc<OfflineRecognizer>,
    auto: Option<Arc<AutoWhisper>>,
    previous: Lang,
    language: Option<Lang>,
    samples: Vec<f32>,
}

impl Transcribe for OfflineSession {
    fn push(&mut self, samples: &[i16]) -> Option<String> {
        self.samples.extend(i16_to_f32(samples));
        None
    }

    fn finish(&mut self) -> Result<String, String> {
        if self.samples.len() < (TARGET_RATE as usize) / 10 {
            return Ok(String::new());
        }
        let text = decode(&self.recognizer, &self.samples);
        let Some(auto) = self.auto.clone() else {
            return Ok(text);
        };
        if lang::foreign_script(&text) {
            if let Some((retried, language)) = auto.redo(&self.samples, self.previous) {
                self.language = Some(language);
                return Ok(retried);
            }
        }
        self.language = lang::detect(&text);
        Ok(text)
    }

    fn language(&self) -> Option<Lang> {
        self.language
    }
}

pub struct TtsEngine {
    tts: OfflineTts,
    pub sample_rate: u32,
    pub speakers: i32,
    pub provider: &'static str,
    pub device: SpeechDevice,
}

pub fn load_tts(
    spec: &Spec,
    dir: &Path,
    provider: &'static str,
    device: SpeechDevice,
    voicing: Option<Voicing>,
) -> Result<TtsEngine, String> {
    let tokens = need(dir, "tokens", "txt", false)?;
    let data_dir = dir.join("espeak-ng-data");
    let data = path_string(&data_dir).ok_or("the voice folder has an unreadable name")?;
    let mut model = OfflineTtsModelConfig {
        num_threads: threads(),
        provider: Some(provider.to_string()),
        ..OfflineTtsModelConfig::default()
    };
    match spec.family {
        Family::Piper => {
            let onnx = find_file(dir, "", "onnx", false)
                .and_then(|p| path_string(&p))
                .ok_or("the voice is missing its model file")?;
            model.vits = OfflineTtsVitsModelConfig {
                model: Some(onnx),
                tokens: Some(tokens),
                data_dir: Some(data),
                ..OfflineTtsVitsModelConfig::default()
            };
        }
        Family::Kokoro => {
            let onnx = find_file(dir, "model", "onnx", true)
                .and_then(|p| path_string(&p))
                .ok_or("the voice is missing its model file")?;
            let voices = path_string(&dir.join("voices.bin")).ok_or("bad voices path")?;
            model.kokoro = OfflineTtsKokoroModelConfig {
                model: Some(onnx),
                voices: Some(voices),
                tokens: Some(tokens),
                data_dir: Some(data),
                lexicon: voicing.and_then(|v| v.lexicon(dir)),
                lang: voicing.map(|v| v.espeak().to_string()),
                ..OfflineTtsKokoroModelConfig::default()
            };
        }
        _ => return Err("that is not a voice model".into()),
    }
    let config = OfflineTtsConfig {
        model,
        max_num_sentences: 1,
        ..OfflineTtsConfig::default()
    };
    let tts =
        OfflineTts::create(&config).ok_or_else(|| "the voice could not be loaded".to_string())?;
    let sample_rate = tts.sample_rate().max(8000) as u32;
    let speakers = tts.num_speakers().max(1);
    Ok(TtsEngine {
        tts,
        sample_rate,
        speakers,
        provider,
        device,
    })
}

impl TtsEngine {
    pub fn synth(&self, text: &str, speaker: i32, speed: f32) -> Option<Vec<f32>> {
        let config = GenerationConfig {
            sid: speaker.clamp(0, self.speakers - 1),
            speed,
            ..GenerationConfig::default()
        };
        self.tts
            .generate_with_config(text, &config, None::<fn(&[f32], f32) -> bool>)
            .map(|audio| audio.samples().to_vec())
    }
}

pub struct Wake {
    spotter: KeywordSpotter,
    vocabulary: HashSet<String>,
}

pub fn load_wake(dir: &Path) -> Result<Wake, String> {
    let tokens_path = dir.join("tokens.txt");
    let tokens = path_string(&tokens_path).ok_or("bad tokens path")?;
    let vocabulary = read_vocabulary(&tokens_path)?;
    let mut config = KeywordSpotterConfig::default();
    config.model_config.transducer.encoder = Some(need(dir, "encoder", "onnx", true)?);
    config.model_config.transducer.decoder = Some(need(dir, "decoder", "onnx", false)?);
    config.model_config.transducer.joiner = Some(need(dir, "joiner", "onnx", true)?);
    config.model_config.tokens = Some(tokens);
    config.model_config.num_threads = 1;
    config.keywords_buf = Some(
        keyword_line("hey jarvis", &vocabulary, 0.5)
            .unwrap_or_else(|| "▁HE LL O ▁WORLD @HELLO_WORLD\n".to_string()),
    );
    let spotter = KeywordSpotter::create(&config)
        .ok_or_else(|| "the wake word model could not be loaded".to_string())?;
    Ok(Wake {
        spotter,
        vocabulary,
    })
}

fn read_vocabulary(path: &Path) -> Result<HashSet<String>, String> {
    let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
    Ok(text
        .lines()
        .filter_map(|line| line.split_whitespace().next().map(str::to_string))
        .collect())
}

pub fn keyword_tokens(phrase: &str, vocabulary: &HashSet<String>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut any = false;
    for word in phrase.split_whitespace() {
        let upper: Vec<char> = word.to_uppercase().chars().collect();
        if upper.is_empty() {
            continue;
        }
        any = true;
        let mut text: Vec<char> = vec!['▁'];
        text.extend(upper);
        let mut start = 0;
        while start < text.len() {
            let mut end = text.len();
            let mut matched = None;
            while end > start {
                let piece: String = text[start..end].iter().collect();
                if vocabulary.contains(&piece) {
                    matched = Some((piece, end));
                    break;
                }
                end -= 1;
            }
            let (piece, next) = matched?;
            out.push(piece);
            start = next;
        }
    }
    any.then_some(out)
}

pub fn keyword_line(
    phrase: &str,
    vocabulary: &HashSet<String>,
    sensitivity: f32,
) -> Option<String> {
    let tokens = keyword_tokens(phrase, vocabulary)?;
    let threshold = 0.45 - 0.4 * sensitivity.clamp(0.0, 1.0);
    let boost = 1.0 + sensitivity.clamp(0.0, 1.0);
    let label: String = phrase
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_")
        .to_uppercase();
    Some(format!(
        "{} :{boost:.2} #{threshold:.2} @{label}\n",
        tokens.join(" ")
    ))
}

pub struct WakeSession {
    stream: OnlineStream,
}

impl Wake {
    pub fn supports(&self, phrase: &str) -> bool {
        keyword_tokens(phrase, &self.vocabulary).is_some()
    }

    pub fn session(&self, phrase: &str, sensitivity: f32) -> Result<WakeSession, String> {
        let line = keyword_line(phrase, &self.vocabulary, sensitivity)
            .ok_or_else(|| format!("\"{phrase}\" has sounds this wake word model cannot spell"))?;
        Ok(WakeSession {
            stream: self.spotter.create_stream_with_keywords(&line),
        })
    }

    pub fn feed(&self, session: &mut WakeSession, samples: &[i16]) -> bool {
        session
            .stream
            .accept_waveform(TARGET_RATE as i32, &i16_to_f32(samples));
        let mut hit = false;
        while self.spotter.is_ready(&session.stream) {
            self.spotter.decode(&session.stream);
            if let Some(result) = self.spotter.get_result(&session.stream) {
                if !result.keyword.is_empty() {
                    hit = true;
                    self.spotter.reset(&session.stream);
                }
            }
        }
        hit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vocab(items: &[&str]) -> HashSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn spells_a_phrase_with_the_longest_pieces_available() {
        let vocabulary = vocab(&["▁HE", "Y", "▁J", "AR", "V", "IS", "▁HEY", "H", "E"]);
        assert_eq!(
            keyword_tokens("hey jarvis", &vocabulary).unwrap(),
            vec!["▁HEY", "▁J", "AR", "V", "IS"]
        );
    }

    #[test]
    fn shouting_transcripts_become_sentences() {
        assert_eq!(tidy("WHAT TIME IS IT"), "What time is it");
        assert_eq!(tidy("  I THINK I'M LATE  "), "I think I'm late");
        assert_eq!(tidy("TELL ME WHAT I'LL NEED"), "Tell me what I'll need");
        assert_eq!(tidy("Already fine, Thanks"), "Already fine, Thanks");
        assert_eq!(tidy("   "), "");
    }

    #[test]
    fn a_phrase_with_unknown_sounds_is_refused() {
        let vocabulary = vocab(&["▁HE", "Y"]);
        assert!(keyword_tokens("hey jarvis", &vocabulary).is_none());
        assert!(keyword_tokens("   ", &vocabulary).is_none());
    }

    #[test]
    fn the_keyword_line_carries_threshold_and_label() {
        let vocabulary = vocab(&["▁HEY", "▁J", "AR", "V", "IS"]);
        let strict = keyword_line("Hey Jarvis", &vocabulary, 0.0).unwrap();
        let loose = keyword_line("Hey Jarvis", &vocabulary, 1.0).unwrap();
        assert!(strict.starts_with("▁HEY ▁J AR V IS :1.00 #0.45 @HEY_JARVIS"));
        assert!(loose.contains("#0.05"));
        assert!(loose.contains(":2.00"));
        assert!(strict.ends_with('\n'));
    }

    #[test]
    fn reads_the_first_column_of_a_tokens_file() {
        let dir = std::env::temp_dir().join(format!("jarvis-tokens-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("tokens.txt");
        fs::write(&file, "<blk> 0\n▁HE 1\nY 2\n").unwrap();
        let vocabulary = read_vocabulary(&file).unwrap();
        assert!(vocabulary.contains("▁HE"));
        assert!(vocabulary.contains("Y"));
        assert_eq!(vocabulary.len(), 3);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn loading_from_an_empty_folder_reports_the_missing_file() {
        let dir = std::env::temp_dir().join(format!("jarvis-empty-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let spec = super::super::models::spec("zipformer-en-20m").unwrap();
        let error = load_stt(spec, &dir, None).err().unwrap();
        assert!(error.contains("tokens"));
        assert!(load_wake(&dir).is_err());
        fs::remove_dir_all(dir).ok();
    }
}
