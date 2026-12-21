use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::{ErrorKind, SampleFormat};

use super::capture::{classify, find_device, AudioError};
use super::pcm::Resampler;

#[derive(Default)]
struct Shared {
    queue: Mutex<VecDeque<f32>>,
    finished: AtomicBool,
    drained_sent: AtomicBool,
    level: AtomicU32,
}

pub type DrainSink = Arc<dyn Fn() + Send + Sync>;

pub struct Player {
    shared: Arc<Shared>,
    rate: u32,
    resampler: Mutex<Option<(u32, Resampler)>>,
    stop: Option<Sender<()>>,
    thread: Option<JoinHandle<()>>,
    on_drain: Arc<Mutex<Option<DrainSink>>>,
}

impl Player {
    pub fn start(
        device_id: Option<&str>,
        errors: super::capture::ErrorSink,
    ) -> Result<Self, AudioError> {
        let shared = Arc::new(Shared::default());
        let on_drain: Arc<Mutex<Option<DrainSink>>> = Arc::new(Mutex::new(None));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<u32, AudioError>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let wanted = device_id.map(str::to_string);
        let worker_shared = shared.clone();
        let worker_drain = on_drain.clone();
        let thread = std::thread::Builder::new()
            .name("jarvis-speaker".into())
            .spawn(
                move || match build(wanted.as_deref(), worker_shared, worker_drain, errors) {
                    Ok((stream, rate)) => {
                        let _ = ready_tx.send(Ok(rate));
                        let _ = stop_rx.recv();
                        drop(stream);
                    }
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                    }
                },
            )
            .map_err(|e| AudioError::Other(e.to_string()))?;
        match ready_rx.recv() {
            Ok(Ok(rate)) => Ok(Self {
                shared,
                rate,
                resampler: Mutex::new(None),
                stop: Some(stop_tx),
                thread: Some(thread),
                on_drain,
            }),
            Ok(Err(error)) => {
                let _ = thread.join();
                Err(error)
            }
            Err(_) => Err(AudioError::Other("the speaker thread stopped".into())),
        }
    }

    pub fn begin(&self, on_drain: DrainSink) {
        self.shared
            .queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.shared.finished.store(false, Ordering::SeqCst);
        self.shared.drained_sent.store(false, Ordering::SeqCst);
        *self.on_drain.lock().unwrap_or_else(|e| e.into_inner()) = Some(on_drain);
        *self.resampler.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub fn push(&self, samples: &[f32], source_rate: u32) {
        let converted = {
            let mut guard = self.resampler.lock().unwrap_or_else(|e| e.into_inner());
            let needs_new = guard.as_ref().is_none_or(|(rate, _)| *rate != source_rate);
            if needs_new {
                *guard = Some((source_rate, Resampler::new(source_rate, self.rate)));
            }
            guard
                .as_mut()
                .map(|(_, resampler)| resampler.process(samples))
                .unwrap_or_default()
        };
        self.shared
            .queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .extend(converted);
    }

    pub fn finish(&self) {
        self.shared.finished.store(true, Ordering::SeqCst);
    }

    pub fn stop(&self) {
        self.shared
            .queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.shared.finished.store(true, Ordering::SeqCst);
        self.shared.drained_sent.store(true, Ordering::SeqCst);
        self.shared.level.store(0, Ordering::Relaxed);
        *self.on_drain.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub fn drained(&self) -> bool {
        self.shared.finished.load(Ordering::SeqCst)
            && self
                .shared
                .queue
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty()
    }

    pub fn level(&self) -> f32 {
        f32::from_bits(self.shared.level.load(Ordering::Relaxed))
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.stop();
        self.stop.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn fill(shared: &Shared, on_drain: &Mutex<Option<DrainSink>>, channels: usize, out: &mut [f32]) {
    let mut queue = shared.queue.lock().unwrap_or_else(|e| e.into_inner());
    let mut energy = 0.0f32;
    for frame in out.chunks_mut(channels) {
        let sample = queue.pop_front().unwrap_or(0.0);
        energy += sample * sample;
        for slot in frame.iter_mut() {
            *slot = sample;
        }
    }
    let frames = (out.len() / channels).max(1);
    let level = (energy / frames as f32).sqrt();
    shared
        .level
        .store((level * 2.2).min(1.0).to_bits(), Ordering::Relaxed);
    let empty = queue.is_empty();
    drop(queue);
    if empty
        && shared.finished.load(Ordering::SeqCst)
        && !shared.drained_sent.swap(true, Ordering::SeqCst)
    {
        shared.level.store(0, Ordering::Relaxed);
        let sink = on_drain.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(sink) = sink {
            sink();
        }
    }
}

fn build(
    id: Option<&str>,
    shared: Arc<Shared>,
    on_drain: Arc<Mutex<Option<DrainSink>>>,
    errors: super::capture::ErrorSink,
) -> Result<(cpal::Stream, u32), AudioError> {
    let device = find_device(id, false)
        .ok_or_else(|| AudioError::NoDevice("No speaker was found.".into()))?;
    let supported = device
        .default_output_config()
        .map_err(|e| classify(e.kind(), &e.to_string()))?;
    let rate = supported.sample_rate();
    let channels = supported.channels() as usize;
    let format = supported.sample_format();
    let config = cpal::StreamConfig {
        channels: supported.channels(),
        sample_rate: rate,
        buffer_size: cpal::BufferSize::Default,
    };
    let on_error = move |e: cpal::Error| {
        if !matches!(e.kind(), ErrorKind::Xrun | ErrorKind::DeviceChanged) {
            errors(classify(e.kind(), &e.to_string()));
        }
    };
    let stream = match format {
        SampleFormat::F32 => device.build_output_stream::<f32, _, _>(
            config,
            move |out, _| fill(&shared, &on_drain, channels, out),
            on_error,
            None,
        ),
        SampleFormat::I16 => {
            let mut scratch: Vec<f32> = Vec::new();
            device.build_output_stream::<i16, _, _>(
                config,
                move |out, _| {
                    scratch.resize(out.len(), 0.0);
                    fill(&shared, &on_drain, channels, &mut scratch);
                    for (slot, value) in out.iter_mut().zip(&scratch) {
                        *slot = (value.clamp(-1.0, 1.0) * 32767.0) as i16;
                    }
                },
                on_error,
                None,
            )
        }
        other => {
            return Err(AudioError::Other(format!(
                "the speaker uses an unsupported sample format ({other:?})"
            )))
        }
    }
    .map_err(|e| classify(e.kind(), &e.to_string()))?;
    stream
        .play()
        .map_err(|e| classify(e.kind(), &e.to_string()))?;
    Ok((stream, rate))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fill_plays_queued_samples_then_reports_the_drain_once() {
        let shared = Shared::default();
        shared.queue.lock().unwrap().extend([0.5f32; 4]);
        shared.finished.store(true, Ordering::SeqCst);
        let hits = Arc::new(AtomicU32::new(0));
        let counter = hits.clone();
        let sink: DrainSink = Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        let on_drain = Mutex::new(Some(sink));
        let mut out = [0.0f32; 8];
        fill(&shared, &on_drain, 2, &mut out);
        assert_eq!(&out[..8], &[0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        fill(&shared, &on_drain, 2, &mut out);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert!(out.iter().all(|s| *s == 0.0));
    }

    #[test]
    fn fill_does_not_report_a_drain_until_the_producer_is_finished() {
        let shared = Shared::default();
        let hits = Arc::new(AtomicU32::new(0));
        let counter = hits.clone();
        let sink: DrainSink = Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        let on_drain = Mutex::new(Some(sink));
        let mut out = [0.0f32; 4];
        fill(&shared, &on_drain, 1, &mut out);
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        shared.finished.store(true, Ordering::SeqCst);
        fill(&shared, &on_drain, 1, &mut out);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn the_level_tracks_loudness() {
        let shared = Shared::default();
        shared.queue.lock().unwrap().extend([0.4f32; 64]);
        let on_drain = Mutex::new(None);
        let mut out = [0.0f32; 64];
        fill(&shared, &on_drain, 1, &mut out);
        let level = f32::from_bits(shared.level.load(Ordering::Relaxed));
        assert!(level > 0.5 && level <= 1.0, "{level}");
    }
}
