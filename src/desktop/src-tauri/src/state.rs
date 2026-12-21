use std::sync::Mutex;

use crate::connection::ConnectionHandle;
use crate::keychain::Keychain;

pub struct AppState {
    pub connection: Mutex<Option<ConnectionHandle>>,
    pub keychain: Keychain,
    pub http: reqwest::Client,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            connection: Mutex::new(None),
            keychain: Keychain::system(),
            http: crate::attachments::build_client(),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}
