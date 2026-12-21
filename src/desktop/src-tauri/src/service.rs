use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_global_shortcut::GlobalShortcutExt;

use crate::hotkey::{Chord, Edge, HOLD_THRESHOLD};
use crate::input::{
    choose_backend, detect_session, permission_guidance, Access, Backend, Guidance, Session, Shared,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyStatus {
    pub backend: Backend,
    pub accelerator: String,
    pub registered: bool,
    pub session: Session,
    pub access: Access,
    pub message: Option<String>,
    pub guidance: Option<Guidance>,
    pub hold_threshold_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RebindError {
    InUse(String),
    Unavailable(String),
}

struct Inner {
    backend: Backend,
    access: Access,
    session: Session,
    registered: bool,
    message: Option<String>,
    accelerator: String,
    #[cfg(target_os = "linux")]
    listener: Option<crate::input::evdev_backend::Listener>,
}

pub struct HotkeyService {
    shared: Arc<Shared>,
    inner: Mutex<Inner>,
}

fn environment_session() -> Session {
    if cfg!(target_os = "linux") {
        detect_session(
            std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
            std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
            std::env::var("DISPLAY").ok().as_deref(),
        )
    } else {
        Session::Native
    }
}

#[cfg(target_os = "linux")]
fn probe_access() -> Access {
    crate::input::evdev_backend::probe()
}

#[cfg(not(target_os = "linux"))]
fn probe_access() -> Access {
    Access::NotApplicable
}

impl HotkeyService {
    pub fn new(shared: Arc<Shared>) -> Self {
        let accelerator = shared.chord().canonical();
        Self {
            shared,
            inner: Mutex::new(Inner {
                backend: Backend::None,
                access: Access::NotApplicable,
                session: Session::Unknown,
                registered: false,
                message: None,
                accelerator,
                #[cfg(target_os = "linux")]
                listener: None,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn owns(&self, shortcut: &tauri_plugin_global_shortcut::Shortcut) -> bool {
        let accelerator = self.lock().accelerator.clone();
        Chord::parse(&accelerator)
            .ok()
            .and_then(|chord| {
                chord
                    .accelerator()
                    .parse::<tauri_plugin_global_shortcut::Shortcut>()
                    .ok()
            })
            .is_some_and(|own| &own == shortcut)
    }

    pub fn release(&self, app: &AppHandle) {
        let (backend, accelerator) = {
            let inner = self.lock();
            (inner.backend, inner.accelerator.clone())
        };
        if backend == Backend::Plugin {
            if let Ok(chord) = Chord::parse(&accelerator) {
                unregister(app, &chord);
            }
        }
        self.lock().registered = false;
    }

    pub fn plugin_event(&self, pressed: bool) {
        let edge = if pressed {
            Edge::Pressed
        } else {
            Edge::Released
        };
        self.shared.edge(edge, Instant::now());
    }

    pub fn start_with(&self, app: &AppHandle, chord: Chord) -> HotkeyStatus {
        self.shared.rebind(chord, Instant::now());
        self.start(app)
    }

    pub fn start(&self, app: &AppHandle) -> HotkeyStatus {
        let access = probe_access();
        let session = environment_session();
        let backend = choose_backend(cfg!(target_os = "linux"), access, session);
        let chord = self.shared.chord();
        {
            let mut inner = self.lock();
            inner.access = access;
            inner.session = session;
            inner.backend = backend;
            inner.accelerator = chord.canonical();
            inner.registered = false;
            inner.message = None;
        }
        match backend {
            Backend::Evdev => self.start_evdev(),
            Backend::Plugin => {
                let result = register(app, &chord);
                let mut inner = self.lock();
                match result {
                    Ok(()) => inner.registered = true,
                    Err(message) => inner.message = Some(message),
                }
            }
            Backend::None => {
                self.lock().message = Some(
                    "The global shortcut is off because this session cannot deliver it.".into(),
                );
            }
        }
        self.status()
    }

    #[cfg(target_os = "linux")]
    fn start_evdev(&self) {
        let listener = crate::input::evdev_backend::start(self.shared.clone());
        let mut inner = self.lock();
        inner.listener = Some(listener);
        inner.registered = true;
    }

    #[cfg(not(target_os = "linux"))]
    fn start_evdev(&self) {}

    pub fn rebind(&self, app: &AppHandle, chord: Chord) -> Result<HotkeyStatus, RebindError> {
        let (backend, previous) = {
            let inner = self.lock();
            (inner.backend, inner.accelerator.clone())
        };
        match backend {
            Backend::Plugin => {
                let old = Chord::parse(&previous).ok();
                if let Some(old) = &old {
                    unregister(app, old);
                }
                if let Err(message) = register(app, &chord) {
                    if let Some(old) = &old {
                        let _ = register(app, old);
                    }
                    return Err(RebindError::InUse(message));
                }
            }
            Backend::Evdev => {}
            Backend::None => {
                return Err(RebindError::Unavailable(
                    "The shortcut cannot be changed until this session can deliver it.".into(),
                ));
            }
        }
        self.shared.rebind(chord, Instant::now());
        {
            let mut inner = self.lock();
            inner.accelerator = chord.canonical();
            inner.registered = true;
            inner.message = None;
        }
        Ok(self.status())
    }

    pub fn status(&self) -> HotkeyStatus {
        let inner = self.lock();
        HotkeyStatus {
            backend: inner.backend,
            accelerator: inner.accelerator.clone(),
            registered: inner.registered,
            session: inner.session,
            access: inner.access,
            message: inner.message.clone(),
            guidance: permission_guidance(inner.access, inner.backend, inner.session),
            hold_threshold_ms: HOLD_THRESHOLD.as_millis() as u64,
        }
    }
}

fn register(app: &AppHandle, chord: &Chord) -> Result<(), String> {
    let accelerator = chord.accelerator();
    let shortcuts = app.global_shortcut();
    if shortcuts.is_registered(accelerator.as_str()) {
        return Err(format!("{} is already in use.", chord.canonical()));
    }
    shortcuts
        .register(accelerator.as_str())
        .map_err(|error| format!("{} is taken by another app ({error}).", chord.canonical()))
}

fn unregister(app: &AppHandle, chord: &Chord) {
    let _ = app
        .global_shortcut()
        .unregister(chord.accelerator().as_str());
}
