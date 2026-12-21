use std::sync::Arc;

use serde_json::{json, Value};

use super::pcm::pcm_bytes;

pub trait Transport: Send + Sync {
    fn send_text(&self, text: String) -> Result<(), String>;
    fn send_audio(&self, request_id: &str, seq: u32, payload: &[u8]) -> Result<(), String>;
}

pub fn new_id() -> String {
    let mut bytes = [0u8; 16];
    for byte in bytes.iter_mut() {
        *byte = fastrand::u8(..);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    crate::framing::bytes_to_uuid(&bytes)
}

#[derive(Debug, Clone, PartialEq)]
pub enum ServerMsg {
    SttPartial {
        request_id: String,
        text: String,
    },
    SttFinal {
        request_id: String,
        text: String,
    },
    TtsStart {
        request_id: String,
        sample_rate: u32,
        format: String,
    },
    TtsEnd {
        request_id: String,
        cancelled: bool,
        error: Option<String>,
    },
    Error {
        request_id: Option<String>,
        code: String,
        message: String,
    },
}

pub fn wants(raw: &str) -> bool {
    raw.contains("\"stt_") || raw.contains("\"tts_") || raw.contains("\"type\":\"error\"")
}

pub fn parse(raw: &str) -> Option<ServerMsg> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let kind = value.get("type")?.as_str()?;
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
    match kind {
        "stt_partial" => Some(ServerMsg::SttPartial {
            request_id: text("requestId")?,
            text: text("text")?,
        }),
        "stt_final" => Some(ServerMsg::SttFinal {
            request_id: text("requestId")?,
            text: text("text").unwrap_or_default(),
        }),
        "tts_start" => Some(ServerMsg::TtsStart {
            request_id: text("requestId")?,
            sample_rate: value.get("sampleRate").and_then(Value::as_u64)? as u32,
            format: text("format").unwrap_or_else(|| "pcm_s16le".into()),
        }),
        "tts_end" => Some(ServerMsg::TtsEnd {
            request_id: text("requestId")?,
            cancelled: value
                .get("cancelled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            error: text("error"),
        }),
        "error" => Some(ServerMsg::Error {
            request_id: text("requestId"),
            code: text("code").unwrap_or_default(),
            message: text("message").unwrap_or_default(),
        }),
        _ => None,
    }
}

pub const BATCH_BYTES: usize = 640 * 3;

pub struct ServerStt {
    transport: Arc<dyn Transport>,
    pub request_id: String,
    seq: u32,
    batch: Vec<u8>,
    closed: bool,
}

#[derive(Debug, Clone, Default)]
pub struct SttOptions {
    pub engine: Option<String>,
    pub language: Option<String>,
}

impl ServerStt {
    pub fn start(transport: Arc<dyn Transport>, options: &SttOptions) -> Result<Self, String> {
        let request_id = new_id();
        let mut message = json!({
            "type": "stt_start",
            "id": new_id(),
            "requestId": request_id,
            "sampleRate": 16000,
            "encoding": "pcm_s16le",
        });
        if let Some(engine) = &options.engine {
            message["engine"] = json!(engine);
        }
        if let Some(language) = &options.language {
            message["language"] = json!(language);
        }
        transport.send_text(message.to_string())?;
        Ok(Self {
            transport,
            request_id,
            seq: 0,
            batch: Vec::with_capacity(BATCH_BYTES),
            closed: false,
        })
    }

    fn flush(&mut self) -> Result<(), String> {
        if self.batch.is_empty() {
            return Ok(());
        }
        let payload = std::mem::take(&mut self.batch);
        let seq = self.seq;
        self.seq += 1;
        self.transport.send_audio(&self.request_id, seq, &payload)
    }

    pub fn push(&mut self, frame: &[i16]) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        self.batch.extend(pcm_bytes(frame));
        if self.batch.len() >= BATCH_BYTES {
            self.flush()?;
        }
        Ok(())
    }

    pub fn finish(&mut self) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        self.flush()?;
        self.closed = true;
        self.transport.send_text(
            json!({"type": "stt_stop", "id": new_id(), "requestId": self.request_id}).to_string(),
        )
    }

    pub fn cancel(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.batch.clear();
        let _ = self.transport.send_text(
            json!({"type": "stt_cancel", "id": new_id(), "requestId": self.request_id}).to_string(),
        );
    }

    #[cfg(test)]
    pub fn frames_sent(&self) -> u32 {
        self.seq
    }
}

#[derive(Debug, Clone, Default)]
pub struct TtsOptions {
    pub engine: Option<String>,
    pub voice: Option<String>,
    pub language: Option<String>,
}

pub fn tts_request(
    transport: &dyn Transport,
    text: &str,
    options: &TtsOptions,
) -> Result<String, String> {
    let request_id = new_id();
    let mut message = json!({
        "type": "tts_request",
        "id": new_id(),
        "requestId": request_id,
        "text": text.chars().take(4000).collect::<String>(),
        "format": "pcm_s16le",
    });
    if let Some(engine) = &options.engine {
        message["engine"] = json!(engine);
    }
    if let Some(voice) = &options.voice {
        message["voice"] = json!(voice);
    }
    if let Some(language) = &options.language {
        message["language"] = json!(language);
    }
    transport.send_text(message.to_string())?;
    Ok(request_id)
}

pub fn tts_cancel(transport: &dyn Transport, request_id: &str) {
    let _ = transport.send_text(
        json!({"type": "tts_cancel", "id": new_id(), "requestId": request_id}).to_string(),
    );
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct Recorder {
        pub texts: Mutex<Vec<Value>>,
        pub audio: Mutex<Vec<(String, u32, Vec<u8>)>>,
        pub fail: Mutex<bool>,
    }

    impl Transport for Recorder {
        fn send_text(&self, text: String) -> Result<(), String> {
            if *self.fail.lock().unwrap() {
                return Err("not connected".into());
            }
            self.texts
                .lock()
                .unwrap()
                .push(serde_json::from_str(&text).unwrap());
            Ok(())
        }

        fn send_audio(&self, id: &str, seq: u32, payload: &[u8]) -> Result<(), String> {
            self.audio
                .lock()
                .unwrap()
                .push((id.to_string(), seq, payload.to_vec()));
            Ok(())
        }
    }

    #[test]
    fn ids_look_like_version_4_uuids_the_frame_codec_accepts() {
        let id = new_id();
        assert!(crate::framing::is_request_id(&id));
        assert_eq!(id.as_bytes()[14], b'4');
        assert_ne!(id, new_id());
    }

    #[test]
    fn the_stt_flow_is_start_audio_batches_stop() {
        let transport = Arc::new(Recorder::default());
        let options = SttOptions {
            engine: Some("whispercpp".into()),
            language: Some("en".into()),
        };
        let mut stt = ServerStt::start(transport.clone(), &options).unwrap();
        for _ in 0..7 {
            stt.push(&[100i16; 320]).unwrap();
        }
        stt.finish().unwrap();
        let texts = transport.texts.lock().unwrap();
        assert_eq!(texts[0]["type"], "stt_start");
        assert_eq!(texts[0]["sampleRate"], 16000);
        assert_eq!(texts[0]["encoding"], "pcm_s16le");
        assert_eq!(texts[0]["engine"], "whispercpp");
        assert_eq!(texts[0]["language"], "en");
        assert_eq!(texts[0]["requestId"], stt.request_id);
        assert!(texts[0].get("autoSend").is_none());
        assert!(crate::framing::is_request_id(
            texts[0]["id"].as_str().unwrap()
        ));
        assert_eq!(texts[1]["type"], "stt_stop");
        assert_eq!(texts[1]["requestId"], stt.request_id);
        let audio = transport.audio.lock().unwrap();
        let seqs: Vec<u32> = audio.iter().map(|(_, seq, _)| *seq).collect();
        assert_eq!(seqs, vec![0, 1, 2]);
        let total: usize = audio.iter().map(|(_, _, p)| p.len()).sum();
        assert_eq!(total, 7 * 640);
        assert!(audio.iter().all(|(id, _, _)| *id == stt.request_id));
        assert_eq!(stt.frames_sent(), 3);
    }

    #[test]
    fn nothing_is_sent_after_finish_or_cancel() {
        let transport = Arc::new(Recorder::default());
        let mut stt = ServerStt::start(transport.clone(), &SttOptions::default()).unwrap();
        stt.push(&[1i16; 320]).unwrap();
        stt.cancel();
        stt.push(&[1i16; 320]).unwrap();
        stt.finish().unwrap();
        let texts = transport.texts.lock().unwrap();
        assert_eq!(texts.len(), 2);
        assert_eq!(texts[1]["type"], "stt_cancel");
        assert!(transport.audio.lock().unwrap().is_empty());
        assert!(texts[0].get("engine").is_none());
    }

    #[test]
    fn a_dead_connection_fails_the_start() {
        let transport = Arc::new(Recorder::default());
        *transport.fail.lock().unwrap() = true;
        assert!(ServerStt::start(transport, &SttOptions::default()).is_err());
    }

    #[test]
    fn parses_what_the_server_sends() {
        assert_eq!(
            parse(r#"{"type":"stt_partial","id":"x","requestId":"r","text":"hel"}"#),
            Some(ServerMsg::SttPartial {
                request_id: "r".into(),
                text: "hel".into()
            })
        );
        assert_eq!(
            parse(
                r#"{"type":"stt_final","id":"x","requestId":"r","text":"hello","durationMs":900,"engine":"w"}"#
            ),
            Some(ServerMsg::SttFinal {
                request_id: "r".into(),
                text: "hello".into()
            })
        );
        assert_eq!(
            parse(
                r#"{"type":"tts_start","id":"x","requestId":"r","format":"pcm_s16le","sampleRate":22050,"engine":"piper"}"#
            ),
            Some(ServerMsg::TtsStart {
                request_id: "r".into(),
                sample_rate: 22050,
                format: "pcm_s16le".into()
            })
        );
        assert_eq!(
            parse(r#"{"type":"tts_end","id":"x","requestId":"r","cancelled":true}"#),
            Some(ServerMsg::TtsEnd {
                request_id: "r".into(),
                cancelled: true,
                error: None
            })
        );
        assert_eq!(
            parse(
                r#"{"type":"error","id":"x","code":"STT_FAILED","message":"no","requestId":"r"}"#
            ),
            Some(ServerMsg::Error {
                request_id: Some("r".into()),
                code: "STT_FAILED".into(),
                message: "no".into()
            })
        );
        assert_eq!(parse(r#"{"type":"chat_stream"}"#), None);
        assert_eq!(parse("nope"), None);
    }

    #[test]
    fn the_cheap_prefilter_skips_chat_traffic() {
        assert!(wants(r#"{"type":"stt_final","x":1}"#));
        assert!(wants(r#"{"type":"tts_end"}"#));
        assert!(wants(r#"{"type":"error","code":"X"}"#));
        assert!(!wants(r#"{"type":"stream","delta":"hello"}"#));
    }

    #[test]
    fn tts_requests_ask_for_raw_pcm_and_can_be_cancelled() {
        let transport = Recorder::default();
        let options = TtsOptions {
            engine: Some("piper".into()),
            voice: Some("amy".into()),
            language: None,
        };
        let id = tts_request(&transport, "Hello there", &options).unwrap();
        tts_cancel(&transport, &id);
        let texts = transport.texts.lock().unwrap();
        assert_eq!(texts[0]["type"], "tts_request");
        assert_eq!(texts[0]["format"], "pcm_s16le");
        assert_eq!(texts[0]["voice"], "amy");
        assert_eq!(texts[0]["engine"], "piper");
        assert_eq!(texts[0]["text"], "Hello there");
        assert_eq!(texts[1]["type"], "tts_cancel");
        assert_eq!(texts[1]["requestId"], id);
    }
}
