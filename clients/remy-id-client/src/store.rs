//! Where the refresh token lives between launches.
//!
//! The refresh token is the long-lived secret (30 days, rotating): it goes to the OS keychain and
//! nowhere else. Never `localStorage`, never `tauri-plugin-store` (a plain JSON file). The access
//! token stays in memory.
//!
//! | Platform | Store                                                                     |
//! | -------- | ------------------------------------------------------------------------- |
//! | macOS    | [`KeyringStore`]: the login Keychain (generic password)                    |
//! | iOS      | [`KeyringStore`]: the app's Keychain (generic password)                    |
//! | Windows  | [`KeyringStore`]: Credential Manager                                       |
//! | Linux    | [`KeyringStore`]: Secret Service (GNOME Keyring, KWallet) over D-Bus       |
//! | Android  | none built in yet: supply a Keystore-backed [`TokenStore`] (mobile phase) |

use std::sync::Mutex;

/// Why the store failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct StoreError(pub String);

/// Keeps one secret (the serialized session: refresh token plus who it belongs to).
///
/// Calls may block (a keychain prompt); the client runs them on a blocking thread.
pub trait TokenStore: Send + Sync + 'static {
    /// The stored secret, or `None` when there is none.
    fn load(&self) -> Result<Option<String>, StoreError>;
    /// Replaces the stored secret.
    fn save(&self, secret: &str) -> Result<(), StoreError>;
    /// Deletes the stored secret. Deleting nothing is not an error.
    fn delete(&self) -> Result<(), StoreError>;
}

/// In memory only: tests, and apps that should forget the person when they quit.
#[derive(Default)]
pub struct MemoryStore(Mutex<Option<String>>);

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl TokenStore for MemoryStore {
    fn load(&self) -> Result<Option<String>, StoreError> {
        Ok(self
            .0
            .lock()
            .map_err(|e| StoreError(e.to_string()))?
            .clone())
    }

    fn save(&self, secret: &str) -> Result<(), StoreError> {
        *self.0.lock().map_err(|e| StoreError(e.to_string()))? = Some(secret.to_string());
        Ok(())
    }

    fn delete(&self) -> Result<(), StoreError> {
        *self.0.lock().map_err(|e| StoreError(e.to_string()))? = None;
        Ok(())
    }
}

impl std::fmt::Debug for MemoryStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MemoryStore(<redacted>)")
    }
}

/// The OS keychain, through the `keyring` crate: one item, `service` / `account`.
///
/// iOS: the item is a generic password in the app's own Keychain access group, readable only by
/// this app, with the default accessibility (`WhenUnlocked`). It survives app updates and is
/// deleted with the app.
#[cfg(all(feature = "keyring", not(target_os = "android")))]
#[derive(Debug, Clone)]
pub struct KeyringStore {
    service: String,
    account: String,
}

#[cfg(all(feature = "keyring", not(target_os = "android")))]
impl KeyringStore {
    /// `service` is usually the bundle identifier; `account` names the item within it.
    pub fn new(service: impl Into<String>, account: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            account: account.into(),
        }
    }

    pub fn service(&self) -> &str {
        &self.service
    }

    pub fn account(&self) -> &str {
        &self.account
    }

    fn entry(&self) -> Result<keyring::Entry, StoreError> {
        keyring::Entry::new(&self.service, &self.account).map_err(|e| StoreError(e.to_string()))
    }
}

#[cfg(all(feature = "keyring", not(target_os = "android")))]
impl TokenStore for KeyringStore {
    fn load(&self) -> Result<Option<String>, StoreError> {
        match self.entry()?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(StoreError(e.to_string())),
        }
    }

    fn save(&self, secret: &str) -> Result<(), StoreError> {
        self.entry()?
            .set_password(secret)
            .map_err(|e| StoreError(e.to_string()))
    }

    fn delete(&self) -> Result<(), StoreError> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(StoreError(e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_round_trips() {
        let store = MemoryStore::new();
        assert_eq!(store.load().unwrap(), None);
        store.save("a").unwrap();
        store.save("b").unwrap();
        assert_eq!(store.load().unwrap().as_deref(), Some("b"));
        store.delete().unwrap();
        store.delete().unwrap();
        assert_eq!(store.load().unwrap(), None);
        assert!(!format!("{store:?}").contains('b'));
    }
}
