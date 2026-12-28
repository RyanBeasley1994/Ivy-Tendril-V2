//! `/api/ssh-keys`: issuing SSH keys for the machine's shell user from the app, so password logins can
//! stay off. Only enabled when `TENDRIL_SSH_AUTHORIZED_KEYS` names the user's `authorized_keys` (the
//! coding-env container sets it). Behind the same master-secret layer as the API keys: whoever can
//! sign in here can already open a terminal as this user, so this grants nothing new.
//!
//! The private key is generated, returned in the response and never stored; only the public half is
//! appended to `authorized_keys`, tagged `tendril:<name>` so the list can show what each key is for.

use crate::state::AppState;
use axum::extract::Path;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path as FsPath, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

static FILE_LOCK: Mutex<()> = Mutex::new(());
const TAG: &str = "tendril:";

fn configured_path() -> Option<PathBuf> {
    std::env::var("TENDRIL_SSH_AUTHORIZED_KEYS").ok().filter(|p| !p.trim().is_empty()).map(PathBuf::from)
}

/// `ssh-keygen -l` for one public key line: its type, SHA256 fingerprint and comment.
fn describe(line: &str) -> Option<Value> {
    let mut child = Command::new("ssh-keygen")
        .args(["-l", "-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    std::io::Write::write_all(child.stdin.as_mut()?, format!("{line}\n").as_bytes()).ok()?;
    let out = child.wait_with_output().ok()?;
    if !out.status.success() {
        return None;
    }
    // "256 SHA256:abc... comment (ED25519)"
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let mut parts = text.splitn(3, ' ');
    let _bits = parts.next()?;
    let fingerprint = parts.next()?.to_string();
    let rest = parts.next().unwrap_or("");
    let kind = rest.rsplit_once(" (").map(|(_, k)| k.trim_end_matches(')').to_string()).unwrap_or_default();
    let comment = rest.rsplit_once(" (").map(|(c, _)| c).unwrap_or(rest).to_string();
    let issued_here = comment.starts_with(TAG);
    let name = comment.strip_prefix(TAG).unwrap_or(&comment).to_string();
    Some(json!({ "fingerprint": fingerprint, "type": kind, "name": name, "issuedHere": issued_here }))
}

pub fn list_in(path: &FsPath) -> Vec<Value> {
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(describe)
        .collect()
}

fn valid_name(name: &str) -> bool {
    let name = name.trim();
    !name.is_empty() && name.len() <= 60 && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-'))
}

/// Makes a key pair, appends the public half to `path` and returns the pair. The private half exists
/// only in the response.
pub fn create_in(path: &FsPath, name: &str) -> Result<Value, String> {
    let name = name.trim();
    if !valid_name(name) {
        return Err("Name the key with letters, numbers, spaces, dots, dashes or underscores (up to 60)".into());
    }
    let dir = std::env::temp_dir().join(format!("tendril-sshkey-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let result = (|| {
        let key = dir.join("key");
        let status = Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C"])
            .arg(format!("{TAG}{name}"))
            .arg("-f")
            .arg(&key)
            .status()
            .map_err(|e| format!("ssh-keygen is not available: {e}"))?;
        if !status.success() {
            return Err("ssh-keygen failed".to_string());
        }
        let private = std::fs::read_to_string(&key).map_err(|e| e.to_string())?;
        let public = std::fs::read_to_string(dir.join("key.pub")).map_err(|e| e.to_string())?.trim().to_string();
        let info = describe(&public).ok_or("The new key could not be read back")?;

        let _guard = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        let mut existing = std::fs::read_to_string(path).unwrap_or_default();
        if !existing.is_empty() && !existing.ends_with('\n') {
            existing.push('\n');
        }
        existing.push_str(&public);
        existing.push('\n');
        write_private(path, &existing)?;
        Ok(json!({
            "name": name,
            "fingerprint": info["fingerprint"],
            "publicKey": public,
            "privateKey": private,
        }))
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// Removes every line with this fingerprint. Returns whether any went.
pub fn revoke_in(path: &FsPath, fingerprint: &str) -> Result<bool, String> {
    let _guard = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut removed = false;
    let mut kept = String::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let matches = !trimmed.is_empty()
            && !trimmed.starts_with('#')
            && describe(trimmed).map(|d| d["fingerprint"] == fingerprint).unwrap_or(false);
        if matches {
            removed = true;
        } else {
            kept.push_str(line);
            kept.push('\n');
        }
    }
    if removed {
        write_private(path, &kept)?;
    }
    Ok(removed)
}

/// Writes a file only its owner can read, replacing it whole.
fn write_private(path: &FsPath, text: &str) -> Result<(), String> {
    let temporary = path.with_extension("tendril-new");
    std::fs::write(&temporary, text).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&temporary, path).map_err(|e| e.to_string())
}

fn unavailable() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "SSH keys are not managed on this server", "enabled": false }))).into_response()
}

fn server_error(e: impl ToString) -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
}

pub async fn list_handler(State(_state): State<Arc<AppState>>) -> Response {
    let Some(path) = configured_path() else { return unavailable() };
    match tokio::task::spawn_blocking(move || list_in(&path)).await {
        Ok(keys) => {
            let user = std::env::var("USER").ok().filter(|u| !u.is_empty()).unwrap_or_else(|| "dev".into());
            Json(json!({ "enabled": true, "user": user, "keys": keys })).into_response()
        }
        Err(e) => server_error(e),
    }
}

#[derive(Deserialize)]
pub struct CreateBody {
    pub name: String,
}

pub async fn create_handler(State(_state): State<Arc<AppState>>, Json(body): Json<CreateBody>) -> Response {
    let Some(path) = configured_path() else { return unavailable() };
    match tokio::task::spawn_blocking(move || create_in(&path, &body.name)).await {
        Ok(Ok(made)) => (StatusCode::CREATED, Json(made)).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
        Err(e) => server_error(e),
    }
}

pub async fn revoke_handler(State(_state): State<Arc<AppState>>, Path(fingerprint): Path<String>) -> Response {
    let Some(path) = configured_path() else { return unavailable() };
    match tokio::task::spawn_blocking(move || revoke_in(&path, &fingerprint)).await {
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
        Ok(Ok(false)) => (StatusCode::NOT_FOUND, Json(json!({ "error": "no such key" }))).into_response(),
        Ok(Err(e)) => server_error(e),
        Err(e) => server_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        std::env::temp_dir().join(format!("tendril-ssh-test-{}", uuid::Uuid::new_v4().simple())).join(".ssh").join("authorized_keys")
    }

    #[test]
    fn issues_lists_and_revokes_a_key_without_keeping_the_private_half() {
        let path = temp();
        let made = create_in(&path, "laptop").unwrap();
        assert!(made["privateKey"].as_str().unwrap().contains("PRIVATE KEY"));
        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert!(on_disk.contains("ssh-ed25519 ") && on_disk.contains("tendril:laptop"));
        assert!(!on_disk.contains("PRIVATE KEY"), "only the public half is kept");

        let keys = list_in(&path);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0]["name"], "laptop");
        assert_eq!(keys[0]["issuedHere"], true);
        assert_eq!(keys[0]["fingerprint"], made["fingerprint"]);

        assert!(revoke_in(&path, made["fingerprint"].as_str().unwrap()).unwrap());
        assert!(list_in(&path).is_empty());
        assert!(!revoke_in(&path, "SHA256:nope").unwrap());
    }

    #[test]
    fn keeps_other_keys_and_files_private() {
        let path = temp();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let a = create_in(&path, "a").unwrap();
        let b = create_in(&path, "b").unwrap();
        assert!(revoke_in(&path, a["fingerprint"].as_str().unwrap()).unwrap());
        let keys = list_in(&path);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0]["fingerprint"], b["fingerprint"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn refuses_names_that_could_break_the_file() {
        let path = temp();
        for bad in ["", "   ", "a\nssh-rsa AAAA evil", "x;y", &"n".repeat(61)] {
            assert!(create_in(&path, bad).is_err(), "{bad:?}");
        }
        assert!(!path.exists());
    }
}
