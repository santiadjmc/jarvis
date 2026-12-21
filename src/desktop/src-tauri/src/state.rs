use std::sync::{Arc, Mutex};

use crate::connection::ConnectionHandle;
use crate::fanout::Fanout;
use crate::keychain::Keychain;

pub struct AppState {
    pub connection: Mutex<Option<ConnectionHandle>>,
    pub keychain: Keychain,
    pub http: reqwest::Client,
    pub fanout: Arc<Fanout>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            connection: Mutex::new(None),
            keychain: Keychain::system(),
            http: crate::attachments::build_client(),
            fanout: Arc::new(Fanout::new()),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
