use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Serialize;

use super::settings::SpeechDevice;

pub const RUNTIME_ID: &str = "gpu-cuda13";
pub const IDENTIFIER: &str = "io.github.santiadjmc.jarvis";
pub const RUNTIME_LIBS: &[&str] = &[
    "libonnxruntime.so",
    "libonnxruntime_providers_cuda.so",
    "libonnxruntime_providers_shared.so",
    "libsherpa-onnx-c-api.so",
];
pub const SYSTEM_LIBS: &[&str] = &[
    "libcuda.so.1",
    "libcudart.so.13",
    "libcublas.so.13",
    "libcublasLt.so.13",
    "libcurand.so.10",
    "libcudnn.so.9",
];
pub const SYSTEM_HINT: &str =
    "Install the NVIDIA driver, CUDA 13 and cuDNN 9 (Arch: nvidia-utils cuda cudnn).";

const ACTIVE: &str = "JARVIS_GPU_RUNTIME";
const ORIGINAL: &str = "JARVIS_GPU_LD_ORIGINAL";
const PENDING: &str = "gpu-pending";
const FAILED: &str = "gpu-failed";

static RUNNING: OnceLock<bool> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Choice {
    Gpu,
    Cpu(Option<String>),
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub supported: bool,
    pub runtime_installed: bool,
    pub missing_system: Vec<String>,
    pub hint: &'static str,
    pub active: bool,
    pub failed: bool,
}

pub fn supported() -> bool {
    cfg!(all(target_os = "linux", target_arch = "x86_64"))
}

pub fn active() -> bool {
    RUNNING.get().copied().unwrap_or(false)
}

pub fn runtime_dir(models: &Path) -> PathBuf {
    models.join(RUNTIME_ID).join("lib")
}

pub fn runtime_installed(models: &Path) -> bool {
    let dir = models.join(RUNTIME_ID);
    dir.join(".ready").is_file()
        && RUNTIME_LIBS
            .iter()
            .all(|name| runtime_dir(models).join(name).is_file())
}

pub fn wanted_file(name: &str) -> bool {
    RUNTIME_LIBS.contains(&name)
}

#[cfg(target_os = "linux")]
fn can_load(name: &str) -> bool {
    let Ok(c_name) = std::ffi::CString::new(name) else {
        return false;
    };
    unsafe {
        let handle = libc::dlopen(c_name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
        if handle.is_null() {
            false
        } else {
            libc::dlclose(handle);
            true
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn can_load(_name: &str) -> bool {
    false
}

pub fn missing_system() -> Vec<String> {
    SYSTEM_LIBS
        .iter()
        .filter(|name| !can_load(name))
        .map(|name| name.to_string())
        .collect()
}

pub fn marker(models: &Path, name: &str) -> PathBuf {
    models.join(name)
}

pub fn mark_pending(models: &Path) {
    let _ = std::fs::write(marker(models, PENDING), "");
}

pub fn clear_pending(models: &Path) {
    let _ = std::fs::remove_file(marker(models, PENDING));
}

pub fn failed(models: &Path) -> bool {
    marker(models, FAILED).exists()
}

pub fn forgive(models: &Path) {
    let _ = std::fs::remove_file(marker(models, FAILED));
    let _ = std::fs::remove_file(marker(models, PENDING));
}

pub fn status(models: &Path) -> Status {
    Status {
        supported: supported(),
        runtime_installed: runtime_installed(models),
        missing_system: if supported() {
            missing_system()
        } else {
            Vec::new()
        },
        hint: SYSTEM_HINT,
        active: active(),
        failed: failed(models),
    }
}

pub fn choose(device: SpeechDevice, models: &Path) -> Choice {
    if device == SpeechDevice::Cpu {
        return Choice::Cpu(None);
    }
    if active() {
        return Choice::Gpu;
    }
    if device == SpeechDevice::Auto {
        let note = (supported() && failed(models)).then(|| reason(models));
        return Choice::Cpu(note);
    }
    Choice::Cpu(Some(reason(models)))
}

fn reason(models: &Path) -> String {
    if !supported() {
        return "GPU speech is only available on Linux for now, so the CPU is speaking.".into();
    }
    if !runtime_installed(models) {
        return "GPU speech needs its runtime. Install it in Settings, Voice, then restart Jarvis."
            .into();
    }
    if failed(models) {
        return "GPU speech crashed last time, so the CPU is speaking. Pick the device again to retry."
            .into();
    }
    let missing = missing_system();
    if !missing.is_empty() {
        return format!(
            "GPU speech is missing {}. {SYSTEM_HINT}",
            missing.join(", ")
        );
    }
    "Restart Jarvis to move speech to the GPU.".into()
}

pub fn data_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share"))
        })?;
    Some(base.join(IDENTIFIER))
}

pub fn stored_device(data: &Path) -> SpeechDevice {
    let raw = std::fs::read_to_string(data.join("voice.json")).unwrap_or_default();
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|value| value.get("settings")?.get("speechDevice").cloned())
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default()
}

pub fn wants_runtime(data: &Path) -> Option<PathBuf> {
    if !supported() || stored_device(data) == SpeechDevice::Cpu {
        return None;
    }
    let models = data.join("voice-models");
    if !runtime_installed(&models) {
        return None;
    }
    if marker(&models, PENDING).exists() {
        let _ = std::fs::rename(marker(&models, PENDING), marker(&models, FAILED));
    }
    if failed(&models) || !missing_system().is_empty() {
        return None;
    }
    Some(runtime_dir(&models))
}

#[cfg(target_os = "linux")]
pub fn boot() {
    use std::os::unix::process::CommandExt;

    if std::env::var_os(ACTIVE).is_some() {
        match std::env::var_os(ORIGINAL) {
            Some(original) if !original.is_empty() => {
                std::env::set_var("LD_LIBRARY_PATH", original)
            }
            _ => std::env::remove_var("LD_LIBRARY_PATH"),
        }
        std::env::remove_var(ACTIVE);
        std::env::remove_var(ORIGINAL);
        let _ = RUNNING.set(true);
        return;
    }
    let _ = RUNNING.set(false);
    let Some(lib) = data_dir().and_then(|data| wants_runtime(&data)) else {
        return;
    };
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let original = std::env::var_os("LD_LIBRARY_PATH").unwrap_or_default();
    let mut path = lib.into_os_string();
    if !original.is_empty() {
        path.push(":");
        path.push(&original);
    }
    let mut command = std::process::Command::new(exe);
    let mut args = std::env::args_os();
    if let Some(zero) = args.next() {
        command.arg0(zero);
    }
    command
        .args(args)
        .env("LD_LIBRARY_PATH", path)
        .env(ACTIVE, "1")
        .env(ORIGINAL, original);
    let _ = command.exec();
}

#[cfg(not(target_os = "linux"))]
pub fn boot() {
    let _ = RUNNING.set(false);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jarvis-gpu-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn install(models: &Path) {
        let lib = runtime_dir(models);
        fs::create_dir_all(&lib).unwrap();
        for name in RUNTIME_LIBS {
            fs::write(lib.join(name), "x").unwrap();
        }
        fs::write(models.join(RUNTIME_ID).join(".ready"), RUNTIME_ID).unwrap();
    }

    #[test]
    fn the_runtime_counts_as_installed_only_with_every_library() {
        let models = temp("installed");
        assert!(!runtime_installed(&models));
        install(&models);
        assert!(runtime_installed(&models));
        fs::remove_file(runtime_dir(&models).join("libonnxruntime.so")).unwrap();
        assert!(!runtime_installed(&models));
        fs::remove_dir_all(models).ok();
    }

    #[test]
    fn the_cpu_choice_never_looks_at_the_gpu() {
        let models = temp("cpu");
        assert_eq!(choose(SpeechDevice::Cpu, &models), Choice::Cpu(None));
        assert_eq!(choose(SpeechDevice::Auto, &models), Choice::Cpu(None));
        fs::remove_dir_all(models).ok();
    }

    #[test]
    fn auto_mentions_a_crash_but_stays_quiet_otherwise() {
        let models = temp("auto");
        assert_eq!(choose(SpeechDevice::Auto, &models), Choice::Cpu(None));
        fs::write(marker(&models, FAILED), "").unwrap();
        if supported() {
            assert!(matches!(
                choose(SpeechDevice::Auto, &models),
                Choice::Cpu(Some(_))
            ));
        }
        fs::remove_dir_all(models).ok();
    }

    #[test]
    fn asking_for_the_gpu_without_it_explains_why() {
        let models = temp("explain");
        match choose(SpeechDevice::Gpu, &models) {
            Choice::Cpu(Some(message)) => assert!(!message.is_empty()),
            other => panic!("unexpected {other:?}"),
        }
        fs::remove_dir_all(models).ok();
    }

    #[test]
    fn a_crash_marker_turns_into_a_failure_that_blocks_the_gpu() {
        let data = temp("crash");
        let models = data.join("voice-models");
        install(&models);
        mark_pending(&models);
        assert!(wants_runtime(&data).is_none());
        assert!(failed(&models));
        assert!(!marker(&models, PENDING).exists());
        forgive(&models);
        assert!(!failed(&models));
        fs::remove_dir_all(data).ok();
    }

    #[test]
    fn reads_the_stored_device_choice() {
        let data = temp("stored");
        assert_eq!(stored_device(&data), SpeechDevice::Auto);
        fs::write(
            data.join("voice.json"),
            r#"{"settings":{"speechDevice":"cpu"}}"#,
        )
        .unwrap();
        assert_eq!(stored_device(&data), SpeechDevice::Cpu);
        assert!(wants_runtime(&data).is_none());
        fs::remove_dir_all(data).ok();
    }

    #[test]
    fn only_the_runtime_libraries_are_wanted_from_the_archive() {
        assert!(wanted_file("libonnxruntime_providers_cuda.so"));
        assert!(!wanted_file("libonnxruntime_providers_tensorrt.so"));
        assert!(!wanted_file("sherpa-onnx-offline"));
    }
}
