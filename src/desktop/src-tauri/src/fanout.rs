use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::connection::{EventSink, LinkState, StatusEvent};

pub trait Tap: Send + Sync + 'static {
    fn text(&self, data: &str);
    fn binary(&self, data: &[u8]) -> bool;
}

#[derive(Default)]
struct Inner {
    tap: Option<Arc<dyn Tap>>,
    primary: Option<Arc<dyn EventSink>>,
    attached: HashMap<String, Arc<dyn EventSink>>,
    status: Option<StatusEvent>,
    hello: Option<String>,
    awaiting_hello: bool,
    generation: u64,
}

pub struct Scoped {
    fanout: Arc<Fanout>,
    generation: u64,
}

impl EventSink for Scoped {
    fn status(&self, event: StatusEvent) {
        if self.fanout.is_current(self.generation) {
            self.fanout.emit_status(event);
        }
    }

    fn text(&self, data: String) {
        if self.fanout.is_current(self.generation) {
            self.fanout.emit_text(data);
        }
    }

    fn binary(&self, data: Vec<u8>) {
        if self.fanout.is_current(self.generation) {
            self.fanout.emit_binary(data);
        }
    }
}

#[derive(Default)]
pub struct Fanout {
    inner: Mutex<Inner>,
}

impl Fanout {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn begin(self: &Arc<Self>, primary: Arc<dyn EventSink>) -> Arc<dyn EventSink> {
        let mut inner = self.lock();
        inner.generation += 1;
        inner.primary = Some(primary);
        inner.status = None;
        inner.hello = None;
        inner.awaiting_hello = false;
        Arc::new(Scoped {
            fanout: self.clone(),
            generation: inner.generation,
        })
    }

    fn is_current(&self, generation: u64) -> bool {
        self.lock().generation == generation
    }

    pub fn attach(&self, label: &str, sink: Arc<dyn EventSink>) {
        let (status, hello) = {
            let mut inner = self.lock();
            inner.attached.insert(label.to_string(), sink.clone());
            (inner.status.clone(), inner.hello.clone())
        };
        if let Some(status) = status {
            sink.status(status);
        }
        if let Some(hello) = hello {
            sink.text(hello);
        }
    }

    pub fn set_tap(&self, tap: Arc<dyn Tap>) {
        self.lock().tap = Some(tap);
    }

    fn tap(&self) -> Option<Arc<dyn Tap>> {
        self.lock().tap.clone()
    }

    pub fn attached(&self) -> usize {
        self.lock().attached.len()
    }

    fn sinks(&self) -> Vec<Arc<dyn EventSink>> {
        let inner = self.lock();
        inner
            .primary
            .iter()
            .chain(inner.attached.values())
            .cloned()
            .collect()
    }
}

impl Fanout {
    fn emit_status(&self, event: StatusEvent) {
        {
            let mut inner = self.lock();
            inner.awaiting_hello = event.state == LinkState::Open;
            if event.state != LinkState::Open {
                inner.hello = None;
            }
            inner.status = Some(event.clone());
        }
        for sink in self.sinks() {
            sink.status(event.clone());
        }
    }

    fn emit_text(&self, data: String) {
        if let Some(tap) = self.tap() {
            tap.text(&data);
        }
        {
            let mut inner = self.lock();
            if inner.awaiting_hello {
                inner.awaiting_hello = false;
                inner.hello = Some(data.clone());
            }
        }
        for sink in self.sinks() {
            sink.text(data.clone());
        }
    }

    fn emit_binary(&self, data: Vec<u8>) {
        if let Some(tap) = self.tap() {
            if tap.binary(&data) {
                return;
            }
        }
        for sink in self.sinks() {
            sink.binary(data.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Log {
        lines: Mutex<Vec<String>>,
    }

    impl EventSink for Log {
        fn status(&self, event: StatusEvent) {
            self.lines
                .lock()
                .unwrap()
                .push(format!("status:{:?}", event.state));
        }
        fn text(&self, data: String) {
            self.lines.lock().unwrap().push(format!("text:{data}"));
        }
        fn binary(&self, data: Vec<u8>) {
            self.lines
                .lock()
                .unwrap()
                .push(format!("binary:{}", data.len()));
        }
    }

    fn lines(log: &Log) -> Vec<String> {
        log.lines.lock().unwrap().clone()
    }

    #[test]
    fn delivers_to_primary_and_attached() {
        let fanout = Arc::new(Fanout::new());
        let primary = Arc::new(Log::default());
        let overlay = Arc::new(Log::default());
        let sink = fanout.begin(primary.clone());
        fanout.attach("overlay", overlay.clone());
        sink.status(StatusEvent::new(LinkState::Open));
        sink.text("hello".into());
        sink.text("next".into());
        sink.binary(vec![1, 2]);
        let expected = ["status:Open", "text:hello", "text:next", "binary:2"];
        assert_eq!(lines(&primary), expected);
        assert_eq!(lines(&overlay), expected);
    }

    #[test]
    fn a_late_attach_replays_the_open_state_and_hello() {
        let fanout = Arc::new(Fanout::new());
        let sink = fanout.begin(Arc::new(Log::default()));
        sink.status(StatusEvent::new(LinkState::Open));
        sink.text("hello".into());
        sink.text("later".into());
        let overlay = Arc::new(Log::default());
        fanout.attach("overlay", overlay.clone());
        assert_eq!(lines(&overlay), ["status:Open", "text:hello"]);
        assert_eq!(fanout.attached(), 1);
    }

    #[test]
    fn a_reconnect_forgets_the_old_hello() {
        let fanout = Arc::new(Fanout::new());
        let sink = fanout.begin(Arc::new(Log::default()));
        sink.status(StatusEvent::new(LinkState::Open));
        sink.text("old".into());
        sink.status(StatusEvent::new(LinkState::Reconnecting));
        let overlay = Arc::new(Log::default());
        fanout.attach("overlay", overlay.clone());
        assert_eq!(lines(&overlay), ["status:Reconnecting"]);
        sink.status(StatusEvent::new(LinkState::Open));
        sink.text("new".into());
        assert_eq!(
            lines(&overlay),
            ["status:Reconnecting", "status:Open", "text:new"]
        );
    }

    #[test]
    fn a_replaced_connection_cannot_reach_anyone() {
        let fanout = Arc::new(Fanout::new());
        let overlay = Arc::new(Log::default());
        fanout.attach("overlay", overlay.clone());
        let first = Arc::new(Log::default());
        let old = fanout.begin(first.clone());
        old.status(StatusEvent::new(LinkState::Connecting));
        let second = Arc::new(Log::default());
        let current = fanout.begin(second.clone());
        old.status(StatusEvent::new(LinkState::Closed));
        old.text("stale".into());
        current.status(StatusEvent::new(LinkState::Open));
        assert_eq!(lines(&first), ["status:Connecting"]);
        assert_eq!(lines(&second), ["status:Open"]);
        assert_eq!(lines(&overlay), ["status:Connecting", "status:Open"]);
    }

    #[test]
    fn attaching_again_from_the_same_window_replaces_the_old_sink() {
        let fanout = Arc::new(Fanout::new());
        let sink = fanout.begin(Arc::new(Log::default()));
        let first = Arc::new(Log::default());
        let second = Arc::new(Log::default());
        fanout.attach("overlay", first.clone());
        fanout.attach("overlay", second.clone());
        sink.text("hi".into());
        assert_eq!(fanout.attached(), 1);
        assert!(lines(&first).is_empty());
        assert_eq!(lines(&second), ["text:hi"]);
    }

    #[derive(Default)]
    struct Spy {
        texts: Mutex<Vec<String>>,
        claim: Mutex<bool>,
    }

    impl Tap for Spy {
        fn text(&self, data: &str) {
            self.texts.lock().unwrap().push(data.to_string());
        }
        fn binary(&self, _data: &[u8]) -> bool {
            *self.claim.lock().unwrap()
        }
    }

    #[test]
    fn a_tap_sees_every_message_and_can_claim_binary_frames() {
        let fanout = Arc::new(Fanout::new());
        let primary = Arc::new(Log::default());
        let sink = fanout.begin(primary.clone());
        let spy = Arc::new(Spy::default());
        fanout.set_tap(spy.clone());
        sink.text("one".into());
        sink.binary(vec![1, 2, 3]);
        *spy.claim.lock().unwrap() = true;
        sink.binary(vec![9]);
        sink.text("two".into());
        assert_eq!(*spy.texts.lock().unwrap(), ["one", "two"]);
        assert_eq!(lines(&primary), ["text:one", "binary:3", "text:two"]);
    }

    #[test]
    fn attaching_with_no_connection_sends_nothing() {
        let fanout = Fanout::new();
        let overlay = Arc::new(Log::default());
        fanout.attach("overlay", overlay.clone());
        assert!(lines(&overlay).is_empty());
    }
}
