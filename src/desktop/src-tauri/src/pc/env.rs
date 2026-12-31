use std::path::PathBuf;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CmdOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub trait Runner: Send + Sync {
    fn run(&self, program: &str, args: &[&str]) -> Result<CmdOutput, String>;
    fn run_input(&self, program: &str, args: &[&str], input: &str) -> Result<CmdOutput, String>;
    fn spawn(&self, program: &str, args: &[&str]) -> Result<(), String>;
    fn exists(&self, program: &str) -> bool;
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PlayerState {
    pub bus_name: String,
    pub identity: String,
    pub status: String,
    pub title: Option<String>,
    pub artists: Vec<String>,
    pub album: Option<String>,
    pub position_us: Option<i64>,
    pub length_us: Option<i64>,
    pub can_seek: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Notification {
    pub summary: String,
    pub body: String,
    pub urgency: u8,
    pub timeout_ms: i32,
    pub actions: Vec<(String, String)>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Posted {
    pub id: u32,
    pub action: Option<String>,
    pub closed_reason: Option<u32>,
}

pub trait Bus: Send + Sync {
    fn mpris_players(&self) -> Result<Vec<String>, String>;
    fn mpris_state(&self, bus_name: &str) -> Result<PlayerState, String>;
    fn mpris_control(&self, bus_name: &str, method: &str) -> Result<(), String>;
    fn mpris_seek(&self, bus_name: &str, offset_us: i64) -> Result<(), String>;
    fn lock_screen(&self) -> Result<(), String>;
    fn notify(&self, notification: &Notification) -> Result<u32, String>;
    fn notify_actions(
        &self,
        notification: &Notification,
        wait: std::time::Duration,
        token: &str,
    ) -> Result<Posted, String>;
    fn klipper_present(&self) -> bool;
    fn klipper_get(&self) -> Result<String, String>;
    fn klipper_set(&self, text: &str) -> Result<(), String>;
    fn kwin_present(&self) -> bool;
    fn kwin_run(&self, body: &str) -> Result<String, String>;
    fn portal_screenshot(&self) -> Result<Vec<u8>, String>;
    fn cast_support(&self) -> Result<(), String>;
    fn cast_shot(
        &self,
        token: Option<&str>,
        interactive: bool,
    ) -> Result<super::screen::cast::CastShot, super::screen::cast::CastError>;
}

pub struct Env<'a> {
    pub bus: &'a dyn Bus,
    pub runner: &'a dyn Runner,
    pub app_dirs: Vec<PathBuf>,
}

impl Env<'static> {
    pub fn system() -> Self {
        Self {
            bus: &super::system::SystemBus,
            runner: &super::system::SystemRunner,
            app_dirs: super::launch::default_app_dirs(),
        }
    }
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct FakeRunner {
        pub tools: Vec<String>,
        pub replies: Mutex<HashMap<String, Result<CmdOutput, String>>>,
        pub calls: Mutex<Vec<String>>,
        pub inputs: Mutex<Vec<String>>,
        pub writes: Mutex<Option<Vec<u8>>>,
    }

    impl FakeRunner {
        pub fn with_tools(tools: &[&str]) -> Self {
            Self {
                tools: tools.iter().map(|t| t.to_string()).collect(),
                ..Self::default()
            }
        }

        pub fn reply(&self, line: &str, code: i32, stdout: &str) {
            self.replies.lock().unwrap().insert(
                line.to_string(),
                Ok(CmdOutput {
                    code,
                    stdout: stdout.to_string(),
                    stderr: String::new(),
                }),
            );
        }

        pub fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }

        fn line(program: &str, args: &[&str]) -> String {
            std::iter::once(program)
                .chain(args.iter().copied())
                .collect::<Vec<_>>()
                .join(" ")
        }
    }

    impl Runner for FakeRunner {
        fn run(&self, program: &str, args: &[&str]) -> Result<CmdOutput, String> {
            let line = Self::line(program, args);
            self.calls.lock().unwrap().push(line.clone());
            if let (Some(bytes), Some(path)) = (
                self.writes.lock().unwrap().clone(),
                args.last().filter(|a| a.ends_with(".png")),
            ) {
                std::fs::write(path, bytes).unwrap();
            }
            self.replies
                .lock()
                .unwrap()
                .get(&line)
                .cloned()
                .unwrap_or_else(|| {
                    if self.tools.iter().any(|t| t == program) {
                        Ok(CmdOutput::default())
                    } else {
                        Err(format!("{program} was not found"))
                    }
                })
        }

        fn run_input(
            &self,
            program: &str,
            args: &[&str],
            input: &str,
        ) -> Result<CmdOutput, String> {
            self.inputs.lock().unwrap().push(input.to_string());
            self.run(program, args)
        }

        fn spawn(&self, program: &str, args: &[&str]) -> Result<(), String> {
            let line = Self::line(program, args);
            self.calls.lock().unwrap().push(line.clone());
            match self.replies.lock().unwrap().get(&line) {
                Some(Err(error)) => Err(error.clone()),
                _ => Ok(()),
            }
        }

        fn exists(&self, program: &str) -> bool {
            self.tools.iter().any(|t| t == program)
        }
    }

    pub struct FakeBus {
        pub players: Vec<String>,
        pub states: HashMap<String, PlayerState>,
        pub calls: Mutex<Vec<String>>,
        pub lock: Result<(), String>,
        pub notify: Result<u32, String>,
        pub kwin: bool,
        pub kwin_reply: Result<String, String>,
        pub scripts: Mutex<Vec<String>>,
        pub notifications: Mutex<Vec<Notification>>,
        pub posted: Result<Posted, String>,
        pub klipper: Option<Result<String, String>>,
        pub klipper_writes: Mutex<Vec<String>>,
        pub portal: Result<Vec<u8>, String>,
        pub cast_support: Result<(), String>,
        pub cast: Mutex<
            Vec<Result<crate::pc::screen::cast::CastShot, crate::pc::screen::cast::CastError>>,
        >,
        pub cast_calls: Mutex<Vec<(Option<String>, bool)>>,
    }

    impl Default for FakeBus {
        fn default() -> Self {
            Self {
                players: Vec::new(),
                states: HashMap::new(),
                calls: Mutex::new(Vec::new()),
                lock: Ok(()),
                notify: Ok(7),
                kwin: true,
                kwin_reply: Ok("{}".to_string()),
                scripts: Mutex::new(Vec::new()),
                notifications: Mutex::new(Vec::new()),
                posted: Ok(Posted {
                    id: 9,
                    ..Posted::default()
                }),
                klipper: None,
                klipper_writes: Mutex::new(Vec::new()),
                portal: Err("the screenshot portal is not available".to_string()),
                cast_support: Ok(()),
                cast: Mutex::new(Vec::new()),
                cast_calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl FakeBus {
        pub fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl Bus for FakeBus {
        fn mpris_players(&self) -> Result<Vec<String>, String> {
            Ok(self.players.clone())
        }

        fn mpris_state(&self, bus_name: &str) -> Result<PlayerState, String> {
            self.states
                .get(bus_name)
                .cloned()
                .ok_or_else(|| format!("{bus_name} is gone"))
        }

        fn mpris_control(&self, bus_name: &str, method: &str) -> Result<(), String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{bus_name} {method}"));
            Ok(())
        }

        fn mpris_seek(&self, bus_name: &str, offset_us: i64) -> Result<(), String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{bus_name} Seek {offset_us}"));
            Ok(())
        }

        fn lock_screen(&self) -> Result<(), String> {
            self.calls.lock().unwrap().push("lock".to_string());
            self.lock.clone()
        }

        fn notify(&self, notification: &Notification) -> Result<u32, String> {
            self.notifications
                .lock()
                .unwrap()
                .push(notification.clone());
            self.notify.clone()
        }

        fn notify_actions(
            &self,
            notification: &Notification,
            _wait: std::time::Duration,
            _token: &str,
        ) -> Result<Posted, String> {
            self.notifications
                .lock()
                .unwrap()
                .push(notification.clone());
            self.posted.clone()
        }

        fn klipper_present(&self) -> bool {
            self.klipper.is_some()
        }

        fn klipper_get(&self) -> Result<String, String> {
            self.klipper.clone().unwrap_or(Err("no klipper".into()))
        }

        fn klipper_set(&self, text: &str) -> Result<(), String> {
            self.klipper_writes.lock().unwrap().push(text.to_string());
            Ok(())
        }

        fn kwin_present(&self) -> bool {
            self.kwin
        }

        fn kwin_run(&self, body: &str) -> Result<String, String> {
            self.scripts.lock().unwrap().push(body.to_string());
            self.kwin_reply.clone()
        }

        fn portal_screenshot(&self) -> Result<Vec<u8>, String> {
            self.portal.clone()
        }

        fn cast_support(&self) -> Result<(), String> {
            self.cast_support.clone()
        }

        fn cast_shot(
            &self,
            token: Option<&str>,
            interactive: bool,
        ) -> Result<crate::pc::screen::cast::CastShot, crate::pc::screen::cast::CastError> {
            self.cast_calls
                .lock()
                .unwrap()
                .push((token.map(str::to_string), interactive));
            let mut queue = self.cast.lock().unwrap();
            if queue.is_empty() {
                Err(crate::pc::screen::cast::CastError::Failed(
                    "nothing scripted".into(),
                ))
            } else {
                queue.remove(0)
            }
        }
    }

    #[derive(Default)]
    pub struct Fakes {
        pub bus: FakeBus,
        pub runner: FakeRunner,
        pub app_dirs: Vec<std::path::PathBuf>,
    }

    impl Fakes {
        pub fn env(&self) -> Env<'_> {
            Env {
                bus: &self.bus,
                runner: &self.runner,
                app_dirs: self.app_dirs.clone(),
            }
        }
    }
}
