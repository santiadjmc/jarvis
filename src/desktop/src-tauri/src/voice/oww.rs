use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::ort::{Ort, OrtSession};

pub const CHUNK: usize = 1280;
const MEL_WINDOW: usize = CHUNK + 480;
const MEL_BINS: usize = 32;
const MEL_FRAMES: usize = 76;
const EMBED_DIM: usize = 96;
const EMBED_FRAMES: usize = 16;

pub const MEL_FILE: &str = "melspectrogram.onnx";
pub const EMBEDDING_FILE: &str = "embedding_model.onnx";
pub const CLASSIFIER_FILE: &str = "hey_jarvis_v0.1.onnx";

pub struct OwwModels {
    mel: OrtSession,
    embedding: OrtSession,
    classifier: OrtSession,
}

pub fn model_files(dir: &Path) -> [PathBuf; 3] {
    [
        dir.join(MEL_FILE),
        dir.join(EMBEDDING_FILE),
        dir.join(CLASSIFIER_FILE),
    ]
}

impl OwwModels {
    pub fn load(dir: &Path) -> Result<OwwModels, String> {
        let ort = Ort::get()?;
        let [mel, embedding, classifier] = model_files(dir);
        Ok(OwwModels {
            mel: ort.session(&mel, 1)?,
            embedding: ort.session(&embedding, 1)?,
            classifier: ort.session(&classifier, 1)?,
        })
    }
}

pub struct Pipeline {
    models: Arc<OwwModels>,
    pending: Vec<f32>,
    raw: VecDeque<f32>,
    mel: VecDeque<[f32; MEL_BINS]>,
    embeddings: VecDeque<[f32; EMBED_DIM]>,
}

impl Pipeline {
    pub fn new(models: Arc<OwwModels>) -> Pipeline {
        Pipeline {
            models,
            pending: Vec::with_capacity(CHUNK * 2),
            raw: VecDeque::with_capacity(MEL_WINDOW + CHUNK),
            mel: VecDeque::with_capacity(MEL_FRAMES + 16),
            embeddings: VecDeque::with_capacity(EMBED_FRAMES + 2),
        }
    }

    pub fn feed(&mut self, samples: &[i16]) -> Vec<f32> {
        self.pending.extend(samples.iter().map(|s| *s as f32));
        let mut scores = Vec::new();
        while self.pending.len() >= CHUNK {
            let chunk: Vec<f32> = self.pending.drain(..CHUNK).collect();
            match self.step(&chunk) {
                Ok(Some(score)) => scores.push(score),
                Ok(None) => {}
                Err(error) => {
                    log::warn!("voice: wake word model failed: {error}");
                    self.reset();
                }
            }
        }
        scores
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.raw.clear();
        self.mel.clear();
        self.embeddings.clear();
    }

    fn step(&mut self, chunk: &[f32]) -> Result<Option<f32>, String> {
        self.raw.extend(chunk.iter().copied());
        while self.raw.len() > MEL_WINDOW {
            self.raw.pop_front();
        }
        if self.raw.len() < MEL_WINDOW {
            return Ok(None);
        }
        let mut window: Vec<f32> = self.raw.iter().copied().collect();
        let mel = self.models.mel.run(&mut window, &[1, MEL_WINDOW as i64])?;
        for frame in mel.as_chunks::<MEL_BINS>().0 {
            let mut row = [0.0f32; MEL_BINS];
            for (slot, value) in row.iter_mut().zip(frame) {
                *slot = value / 10.0 + 2.0;
            }
            self.mel.push_back(row);
        }
        while self.mel.len() > MEL_FRAMES {
            self.mel.pop_front();
        }
        if self.mel.len() < MEL_FRAMES {
            return Ok(None);
        }
        let mut features: Vec<f32> = self.mel.iter().flatten().copied().collect();
        let embedded = self
            .models
            .embedding
            .run(&mut features, &[1, MEL_FRAMES as i64, MEL_BINS as i64, 1])?;
        if embedded.len() < EMBED_DIM {
            return Err("the embedding model returned too little".into());
        }
        let mut vector = [0.0f32; EMBED_DIM];
        vector.copy_from_slice(&embedded[..EMBED_DIM]);
        self.embeddings.push_back(vector);
        while self.embeddings.len() > EMBED_FRAMES {
            self.embeddings.pop_front();
        }
        if self.embeddings.len() < EMBED_FRAMES {
            return Ok(None);
        }
        let mut stacked: Vec<f32> = self.embeddings.iter().flatten().copied().collect();
        let out = self
            .models
            .classifier
            .run(&mut stacked, &[1, EMBED_FRAMES as i64, EMBED_DIM as i64])?;
        Ok(out.first().copied())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_files_sit_in_the_given_folder() {
        let files = model_files(Path::new("/models/oww"));
        assert!(files[0].ends_with(MEL_FILE));
        assert!(files[2].ends_with(CLASSIFIER_FILE));
    }

    #[test]
    fn loading_from_an_empty_folder_fails_cleanly() {
        let dir = std::env::temp_dir().join(format!("jarvis-oww-empty-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(OwwModels::load(&dir).is_err());
        std::fs::remove_dir_all(dir).ok();
    }
}
