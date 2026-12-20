use thiserror::Error;

pub const SERVICE: &str = "jarvis-desktop";
pub const ACCOUNT: &str = "api-key";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum KeychainError {
    #[error("no secure keychain is available. On Linux, install and unlock a Secret Service provider such as GNOME Keyring or KWallet.")]
    Unavailable(String),
    #[error("the keychain refused the request: {0}")]
    Failed(String),
}

pub trait SecretBackend: Send + Sync {
    fn set(&self, secret: &str) -> Result<(), KeychainError>;
    fn get(&self) -> Result<Option<String>, KeychainError>;
    fn delete(&self) -> Result<(), KeychainError>;
}

pub fn map_keyring_error(error: &keyring::Error) -> KeychainError {
    match error {
        keyring::Error::NoDefaultStore
        | keyring::Error::NoStorageAccess(_)
        | keyring::Error::PlatformFailure(_) => {
            log::warn!("keychain unavailable: {error}");
            KeychainError::Unavailable(error.to_string())
        }
        other => KeychainError::Failed(other.to_string()),
    }
}

pub struct SystemBackend {
    service: String,
    account: String,
}

impl SystemBackend {
    pub fn new(service: &str, account: &str) -> Self {
        Self {
            service: service.to_string(),
            account: account.to_string(),
        }
    }

    fn entry(&self) -> Result<keyring::Entry, KeychainError> {
        keyring::Entry::new(&self.service, &self.account).map_err(|e| map_keyring_error(&e))
    }
}

impl SecretBackend for SystemBackend {
    fn set(&self, secret: &str) -> Result<(), KeychainError> {
        self.entry()?
            .set_password(secret)
            .map_err(|e| map_keyring_error(&e))
    }

    fn get(&self) -> Result<Option<String>, KeychainError> {
        match self.entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(map_keyring_error(&error)),
        }
    }

    fn delete(&self) -> Result<(), KeychainError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(map_keyring_error(&error)),
        }
    }
}

pub struct Keychain {
    backend: Box<dyn SecretBackend>,
}

impl Keychain {
    pub fn new(backend: Box<dyn SecretBackend>) -> Self {
        Self { backend }
    }

    pub fn system() -> Self {
        Self::new(Box::new(SystemBackend::new(SERVICE, ACCOUNT)))
    }

    pub fn save_key(&self, key: &str) -> Result<(), KeychainError> {
        let key = key.trim();
        if key.is_empty() {
            return Err(KeychainError::Failed("the key is empty".into()));
        }
        self.backend.set(key)
    }

    pub fn load_key(&self) -> Result<Option<String>, KeychainError> {
        Ok(self.backend.get()?.filter(|key| !key.is_empty()))
    }

    pub fn clear_key(&self) -> Result<(), KeychainError> {
        self.backend.delete()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryBackend {
        value: Mutex<Option<String>>,
        fail_with: Mutex<Option<KeychainError>>,
    }

    impl MemoryBackend {
        fn failing(error: KeychainError) -> Self {
            Self {
                value: Mutex::new(None),
                fail_with: Mutex::new(Some(error)),
            }
        }

        fn check(&self) -> Result<(), KeychainError> {
            match self.fail_with.lock().unwrap().clone() {
                Some(error) => Err(error),
                None => Ok(()),
            }
        }
    }

    impl SecretBackend for MemoryBackend {
        fn set(&self, secret: &str) -> Result<(), KeychainError> {
            self.check()?;
            *self.value.lock().unwrap() = Some(secret.to_string());
            Ok(())
        }

        fn get(&self) -> Result<Option<String>, KeychainError> {
            self.check()?;
            Ok(self.value.lock().unwrap().clone())
        }

        fn delete(&self) -> Result<(), KeychainError> {
            self.check()?;
            *self.value.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn saves_loads_and_clears_the_key() {
        let keychain = Keychain::new(Box::new(MemoryBackend::default()));
        assert_eq!(keychain.load_key().unwrap(), None);
        keychain.save_key("  jvs_abc  ").unwrap();
        assert_eq!(keychain.load_key().unwrap().as_deref(), Some("jvs_abc"));
        keychain.clear_key().unwrap();
        assert_eq!(keychain.load_key().unwrap(), None);
    }

    #[test]
    fn refuses_to_store_an_empty_key() {
        let keychain = Keychain::new(Box::new(MemoryBackend::default()));
        assert!(matches!(
            keychain.save_key("   "),
            Err(KeychainError::Failed(_))
        ));
        assert_eq!(keychain.load_key().unwrap(), None);
    }

    #[test]
    fn surfaces_an_unavailable_keychain_with_a_clear_message() {
        let keychain = Keychain::new(Box::new(MemoryBackend::failing(
            KeychainError::Unavailable("no secret service".into()),
        )));
        let error = keychain.save_key("jvs_abc").unwrap_err();
        assert!(error
            .to_string()
            .contains("no secure keychain is available"));
        assert!(error.to_string().contains("Secret Service"));
        assert!(keychain.load_key().is_err());
        assert!(keychain.clear_key().is_err());
    }

    #[test]
    fn maps_keyring_errors_to_availability() {
        assert!(matches!(
            map_keyring_error(&keyring::Error::NoDefaultStore),
            KeychainError::Unavailable(_)
        ));
        let denied = keyring::Error::NoStorageAccess("locked".into());
        assert!(matches!(
            map_keyring_error(&denied),
            KeychainError::Unavailable(_)
        ));
        let platform = keyring::Error::PlatformFailure("dbus".into());
        assert!(matches!(
            map_keyring_error(&platform),
            KeychainError::Unavailable(_)
        ));
        assert!(matches!(
            map_keyring_error(&keyring::Error::TooLong("x".into(), 1)),
            KeychainError::Failed(_)
        ));
    }
}
