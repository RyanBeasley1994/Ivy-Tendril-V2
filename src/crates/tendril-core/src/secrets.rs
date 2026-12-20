//! The secret store: named values a manager or worker can *use* but is never shown.
//!
//! Secrets are saved by name under a scope (a project's manager session), kept encrypted on disk
//! (`<home>/secrets/store.enc`, ChaCha20-Poly1305) so they survive daemon restarts and releases, and
//! handed to a command only through `tendril secret run`, which also scrubs the values from whatever
//! the command prints. The key sits beside the data folder, not in it, so a copy or backup of the
//! data folder alone cannot be decrypted.
//!
//! This keeps values out of chat, notes, logs and tool output. It does not stop a process running as
//! the same operating-system user from reading the key file: that needs a separate user or machine.

use base64::Engine as _;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use rand::RngCore;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const MAX_SECRETS_PER_SCOPE: usize = 20;
const MAX_VALUE_BYTES: usize = 16 * 1024;
const MAX_NAME_BYTES: usize = 48;

type Scopes = BTreeMap<String, BTreeMap<String, String>>;

#[derive(Debug, PartialEq, Eq)]
pub enum SecretError {
    BadName,
    BadValue,
    Exists,
    TooMany,
    Missing,
    Storage(String),
}

impl std::fmt::Display for SecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadName => write!(f, "A secret name is 1-48 letters, digits, spaces, dots, dashes or underscores"),
            Self::BadValue => write!(f, "A secret value must be non-empty, under 16 KiB, with no NUL and not contain its name"),
            Self::Exists => write!(f, "That name is already saved; remove it first to replace it"),
            Self::TooMany => write!(f, "A scope holds at most {MAX_SECRETS_PER_SCOPE} secrets"),
            Self::Missing => write!(f, "No such secret"),
            Self::Storage(e) => write!(f, "The secret store could not be read or written: {e}"),
        }
    }
}

impl std::error::Error for SecretError {}

pub struct SecretStore {
    file: PathBuf,
    key_file: PathBuf,
}

/// The key file: `TENDRIL_SECRET_KEY_FILE`, or a hidden file next to the data folder.
fn default_key_file(home: &Path) -> PathBuf {
    if let Some(path) = std::env::var_os("TENDRIL_SECRET_KEY_FILE").filter(|p| !p.is_empty()) {
        return PathBuf::from(path);
    }
    let name = home.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "tendril".into());
    home.parent().unwrap_or(home).join(format!(".{}.secret.key", name.trim_start_matches('.')))
}

fn storage<E: std::fmt::Display>(e: E) -> SecretError {
    SecretError::Storage(e.to_string())
}

impl SecretStore {
    pub fn open(home: &Path) -> Self {
        Self::with_key_file(home, default_key_file(home))
    }

    pub fn with_key_file(home: &Path, key_file: PathBuf) -> Self {
        Self { file: home.join("secrets").join("store.enc"), key_file }
    }

    fn key(&self, create: bool) -> Result<Option<[u8; 32]>, SecretError> {
        match std::fs::read_to_string(&self.key_file) {
            Ok(text) => {
                let bytes = base64::engine::general_purpose::STANDARD.decode(text.trim()).map_err(storage)?;
                bytes.try_into().map(Some).map_err(|_| SecretError::Storage("the key file is not 32 bytes".into()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && create => {
                let mut key = [0u8; 32];
                rand::rng().fill_bytes(&mut key);
                if let Some(dir) = self.key_file.parent() {
                    std::fs::create_dir_all(dir).map_err(storage)?;
                }
                write_private(&self.key_file, base64::engine::general_purpose::STANDARD.encode(key).as_bytes())?;
                Ok(Some(key))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(storage(e)),
        }
    }

    fn load(&self) -> Result<Scopes, SecretError> {
        let raw = match std::fs::read(&self.file) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Scopes::new()),
            Err(e) => return Err(storage(e)),
        };
        let key = self.key(false)?.ok_or_else(|| SecretError::Storage("secrets exist but their key file is missing".into()))?;
        if raw.len() < 13 {
            return Err(SecretError::Storage("the store is truncated".into()));
        }
        let (nonce, body) = raw.split_at(12);
        let plain = ChaCha20Poly1305::new(Key::from_slice(&key))
            .decrypt(Nonce::from_slice(nonce), body)
            .map_err(|_| SecretError::Storage("the store does not decrypt with this key".into()))?;
        serde_json::from_slice(&plain).map_err(storage)
    }

    fn save(&self, scopes: &Scopes) -> Result<(), SecretError> {
        let key = self.key(true)?.expect("created");
        let mut nonce = [0u8; 12];
        rand::rng().fill_bytes(&mut nonce);
        let body = ChaCha20Poly1305::new(Key::from_slice(&key))
            .encrypt(Nonce::from_slice(&nonce), serde_json::to_vec(scopes).map_err(storage)?.as_slice())
            .map_err(|_| SecretError::Storage("encryption failed".into()))?;
        let mut out = nonce.to_vec();
        out.extend(body);
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(storage)?;
        }
        let tmp = self.file.with_extension("tmp");
        write_private(&tmp, &out)?;
        std::fs::rename(&tmp, &self.file).map_err(storage)
    }

    pub fn names(&self, scope: &str) -> Result<Vec<String>, SecretError> {
        Ok(self.load()?.get(scope).map(|m| m.keys().cloned().collect()).unwrap_or_default())
    }

    pub fn get(&self, scope: &str, name: &str) -> Result<String, SecretError> {
        self.load()?.get(scope).and_then(|m| m.get(name)).cloned().ok_or(SecretError::Missing)
    }

    pub fn set(&self, scope: &str, name: &str, value: &str) -> Result<(), SecretError> {
        if name.is_empty()
            || name.len() > MAX_NAME_BYTES
            || name.trim() != name
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b" ._-".contains(&b))
        {
            return Err(SecretError::BadName);
        }
        if value.trim().is_empty() || value.contains('\0') || value.len() > MAX_VALUE_BYTES || name.contains(value) {
            return Err(SecretError::BadValue);
        }
        let mut all = self.load()?;
        let entries = all.entry(scope.to_string()).or_default();
        if entries.contains_key(name) {
            return Err(SecretError::Exists);
        }
        if entries.len() >= MAX_SECRETS_PER_SCOPE {
            return Err(SecretError::TooMany);
        }
        entries.insert(name.to_string(), value.to_string());
        self.save(&all)
    }

    pub fn remove(&self, scope: &str, name: &str) -> Result<(), SecretError> {
        let mut all = self.load()?;
        if let Some(entries) = all.get_mut(scope) {
            entries.remove(name);
            if entries.is_empty() {
                all.remove(scope);
            }
        }
        self.save(&all)
    }
}

/// `text` with every occurrence of each value replaced by `‹name›`, longest values first.
pub fn scrub(text: &str, values: &[(String, String)]) -> String {
    let mut sorted: Vec<&(String, String)> = values.iter().filter(|(_, v)| !v.is_empty()).collect();
    sorted.sort_by_key(|(_, v)| std::cmp::Reverse(v.len()));
    let mut out = text.to_string();
    for (name, value) in sorted {
        out = out.replace(value.as_str(), &format!("‹{name}›"));
    }
    out
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), SecretError> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path).map_err(storage)?;
    file.write_all(bytes).map_err(storage)
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), SecretError> {
    std::fs::write(path, bytes).map_err(storage)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, SecretStore) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let key = dir.path().join("key");
        (dir, SecretStore::with_key_file(&home, key))
    }

    #[test]
    fn secrets_survive_reopening_and_are_not_plaintext_on_disk() {
        let (dir, s) = store();
        s.set("manager-a", "Client ID", "fixture-credential-123").unwrap();
        let again = SecretStore::with_key_file(&dir.path().join("home"), dir.path().join("key"));
        assert_eq!(again.get("manager-a", "Client ID").unwrap(), "fixture-credential-123");
        assert_eq!(again.names("manager-a").unwrap(), vec!["Client ID"]);
        assert!(again.names("manager-b").unwrap().is_empty());
        let on_disk = std::fs::read(dir.path().join("home/secrets/store.enc")).unwrap();
        assert!(!String::from_utf8_lossy(&on_disk).contains("fixture-credential"));
        assert!(!String::from_utf8_lossy(&on_disk).contains("Client ID"));
    }

    #[test]
    fn rules_match_the_old_private_input() {
        let (_d, s) = store();
        assert_eq!(s.set("m", "", "v"), Err(SecretError::BadName));
        assert_eq!(s.set("m", "bad/name", "v"), Err(SecretError::BadName));
        assert_eq!(s.set("m", "n", "  "), Err(SecretError::BadValue));
        assert_eq!(s.set("m", "abc", "bc"), Err(SecretError::BadValue));
        s.set("m", "n", "value").unwrap();
        assert_eq!(s.set("m", "n", "other"), Err(SecretError::Exists));
        s.remove("m", "n").unwrap();
        assert_eq!(s.get("m", "n"), Err(SecretError::Missing));
    }

    #[test]
    fn a_wrong_key_does_not_decrypt() {
        let (dir, s) = store();
        s.set("m", "n", "value").unwrap();
        std::fs::remove_file(dir.path().join("key")).unwrap();
        let fresh = SecretStore::with_key_file(&dir.path().join("home"), dir.path().join("key"));
        assert!(matches!(fresh.names("m"), Err(SecretError::Storage(_))));
    }

    #[test]
    fn scrub_hides_values_longest_first() {
        let values = vec![("short".to_string(), "abc".to_string()), ("long".to_string(), "abcdef".to_string())];
        assert_eq!(scrub("x abcdef y abc", &values), "x ‹long› y ‹short›");
    }
}
