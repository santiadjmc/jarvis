use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, SampleFormat};
use serde::Serialize;

use super::pcm::Downmix;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AudioError {
    Permission(String),
    NoDevice(String),
    Busy(String),
    Other(String),
}

impl AudioError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Permission(_) => "mic_permission",
            Self::NoDevice(_) => "mic_missing",
            Self::Busy(_) => "mic_busy",
            Self::Other(_) => "mic_failed",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Permission(m) | Self::NoDevice(m) | Self::Busy(m) | Self::Other(m) => m,
        }
    }
}

impl std::fmt::Display for AudioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

pub fn classify(kind: ErrorKind, detail: &str) -> AudioError {
    match kind {
        ErrorKind::PermissionDenied => AudioError::Permission(permission_hint()),
        ErrorKind::DeviceNotAvailable | ErrorKind::HostUnavailable => {
            AudioError::NoDevice(format!("No usable audio device was found ({detail})."))
        }
        ErrorKind::DeviceBusy => AudioError::Busy(
            "The audio device is in use by another app. Close it and try again.".into(),
        ),
        _ => AudioError::Other(format!("The audio device failed: {detail}")),
    }
}

pub fn permission_hint() -> String {
    if cfg!(target_os = "macos") {
        "Jarvis does not have microphone access. Open System Settings, Privacy & Security, Microphone and turn Jarvis on."
    } else if cfg!(target_os = "windows") {
        "Windows is blocking the microphone. Open Settings, Privacy & security, Microphone and allow desktop apps to use it."
    } else {
        "The system denied access to the microphone. Check your sound server permissions (for example that your user is in the audio group, or that the portal allows it)."
    }
    .to_string()
}

fn describe(device: &cpal::Device) -> Option<DeviceInfo> {
    let name = device.description().ok()?.name().to_string();
    let id = device.id().ok()?.to_string();
    Some(DeviceInfo {
        id,
        name,
        is_default: false,
    })
}

fn list(inputs: bool) -> Vec<DeviceInfo> {
    let host = cpal::default_host();
    let default = if inputs {
        host.default_input_device()
    } else {
        host.default_output_device()
    }
    .and_then(|d| d.id().ok().map(|id| id.to_string()));
    let devices = if inputs {
        host.input_devices().map(|d| d.collect::<Vec<_>>())
    } else {
        host.output_devices().map(|d| d.collect::<Vec<_>>())
    };
    let mut out: Vec<DeviceInfo> = devices
        .unwrap_or_default()
        .iter()
        .filter_map(describe)
        .map(|mut info| {
            info.is_default = default.as_deref() == Some(info.id.as_str());
            info
        })
        .collect();
    out.dedup_by(|a, b| a.id == b.id);
    out
}

pub fn list_inputs() -> Vec<DeviceInfo> {
    list(true)
}

pub fn list_outputs() -> Vec<DeviceInfo> {
    list(false)
}

pub fn find_device(id: Option<&str>, input: bool) -> Option<cpal::Device> {
    let host = cpal::default_host();
    if let Some(wanted) = id {
        let devices = if input {
            host.input_devices().map(|d| d.collect::<Vec<_>>())
        } else {
            host.output_devices().map(|d| d.collect::<Vec<_>>())
        };
        if let Some(found) = devices
            .unwrap_or_default()
            .into_iter()
            .find(|d| d.id().ok().is_some_and(|i| i.to_string() == wanted))
        {
            return Some(found);
        }
    }
    if input {
        host.default_input_device()
    } else {
        host.default_output_device()
    }
}

pub type FrameSink = Arc<dyn Fn(Vec<i16>) + Send + Sync>;
pub type ErrorSink = Arc<dyn Fn(AudioError) + Send + Sync>;

pub struct Capture {
    stop: Option<Sender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl Capture {
    pub fn start(
        device_id: Option<&str>,
        frames: FrameSink,
        errors: ErrorSink,
    ) -> Result<Self, AudioError> {
        let wanted = device_id.map(str::to_string);
        let (ready_tx, ready_rx) = mpsc::channel::<Result<String, AudioError>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name("jarvis-mic".into())
            .spawn(move || {
                let built = build(wanted.as_deref(), frames, errors);
                match built {
                    Ok((stream, name)) => {
                        let _ = ready_tx.send(Ok(name));
                        let _ = stop_rx.recv();
                        drop(stream);
                    }
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                    }
                }
            })
            .map_err(|e| AudioError::Other(e.to_string()))?;
        match ready_rx.recv() {
            Ok(Ok(device)) => {
                log::info!("microphone open: {device}");
                Ok(Self {
                    stop: Some(stop_tx),
                    thread: Some(thread),
                })
            }
            Ok(Err(error)) => {
                let _ = thread.join();
                Err(error)
            }
            Err(_) => Err(AudioError::Other("the microphone thread stopped".into())),
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn build(
    id: Option<&str>,
    frames: FrameSink,
    errors: ErrorSink,
) -> Result<(cpal::Stream, String), AudioError> {
    let device = find_device(id, true)
        .ok_or_else(|| AudioError::NoDevice("No microphone was found.".into()))?;
    let name = device
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|_| "microphone".into());
    let supported = device
        .default_input_config()
        .map_err(|e| classify(e.kind(), &e.to_string()))?;
    let format = supported.sample_format();
    let config = cpal::StreamConfig {
        channels: supported.channels(),
        sample_rate: supported.sample_rate(),
        buffer_size: cpal::BufferSize::Default,
    };
    let mut downmix = Downmix::new(config.channels, config.sample_rate);
    let fail = errors.clone();
    let on_error = move |e: cpal::Error| {
        if !matches!(e.kind(), ErrorKind::Xrun | ErrorKind::DeviceChanged) {
            fail(classify(e.kind(), &e.to_string()));
        }
    };
    let stream = match format {
        SampleFormat::F32 => device.build_input_stream::<f32, _, _>(
            config,
            move |data, _| {
                for frame in downmix.push_f32(data) {
                    frames(frame);
                }
            },
            on_error,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream::<i16, _, _>(
            config,
            move |data, _| {
                for frame in downmix.push_i16(data) {
                    frames(frame);
                }
            },
            on_error,
            None,
        ),
        SampleFormat::U16 => device.build_input_stream::<u16, _, _>(
            config,
            move |data, _| {
                let signed: Vec<i16> = data.iter().map(|s| (*s as i32 - 32768) as i16).collect();
                for frame in downmix.push_i16(&signed) {
                    frames(frame);
                }
            },
            on_error,
            None,
        ),
        SampleFormat::I32 => device.build_input_stream::<i32, _, _>(
            config,
            move |data, _| {
                let signed: Vec<i16> = data.iter().map(|s| (*s >> 16) as i16).collect();
                for frame in downmix.push_i16(&signed) {
                    frames(frame);
                }
            },
            on_error,
            None,
        ),
        other => {
            return Err(AudioError::Other(format!(
                "the microphone uses an unsupported sample format ({other:?})"
            )))
        }
    }
    .map_err(|e| classify(e.kind(), &e.to_string()))?;
    stream
        .play()
        .map_err(|e| classify(e.kind(), &e.to_string()))?;
    Ok((stream, name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_are_sorted_into_helpful_kinds() {
        assert_eq!(
            classify(ErrorKind::PermissionDenied, "x").code(),
            "mic_permission"
        );
        assert_eq!(
            classify(ErrorKind::DeviceNotAvailable, "x").code(),
            "mic_missing"
        );
        assert_eq!(
            classify(ErrorKind::HostUnavailable, "x").code(),
            "mic_missing"
        );
        assert_eq!(classify(ErrorKind::DeviceBusy, "x").code(), "mic_busy");
        assert_eq!(
            classify(ErrorKind::BackendError, "boom").code(),
            "mic_failed"
        );
        assert!(classify(ErrorKind::BackendError, "boom")
            .message()
            .contains("boom"));
    }

    #[test]
    fn the_permission_hint_names_the_place_to_fix_it() {
        let hint = permission_hint();
        assert!(!hint.is_empty());
        if cfg!(target_os = "macos") {
            assert!(hint.contains("System Settings"));
        } else if cfg!(target_os = "windows") {
            assert!(hint.contains("Privacy"));
        } else {
            assert!(hint.contains("audio"));
        }
    }
}
