//! Connecting the desktop app to a Tendril server on another machine. See `service::remote`.

use crate::daemon::resolve_tendril_home;
use crate::error::BridgeError;
use crate::service::remote::{self, RemoteStatusDto, SshConnection};

/// Which server the app is using. Carries the SSH target, never the key or the secret.
#[tauri::command]
pub async fn cmd_get_remote_connection() -> Result<RemoteStatusDto, BridgeError> {
    Ok(remote::status())
}

/// Signs in over SSH with the key; on success saves the connection and restarts the app onto it.
///
/// The sign-in happens before anything is saved, so a key the server does not accept or an unreachable
/// address is reported here and leaves the current connection untouched.
#[tauri::command]
pub async fn cmd_connect_ssh(
    app: tauri::AppHandle,
    host: String,
    user: String,
    port: Option<u16>,
    key_path: String,
    cloudflare: bool,
) -> Result<(), BridgeError> {
    let saved = remote::validate(&SshConnection { host, user, port: port.unwrap_or(22), key_path, cloudflare })
        .map_err(|e| BridgeError::new("INVALID_SSH_CONNECTION", e))?;
    let home = resolve_tendril_home();
    remote::fetch_master(&saved, &home)
        .await
        .map_err(|e| BridgeError::new("SSH_CONNECT_FAILED", e))?;
    remote::save(&home, &saved).map_err(|e| BridgeError::new("REMOTE_SAVE_FAILED", e))?;
    restart_soon(app);
    Ok(())
}

/// Saves a private key made in the app to `~/.ssh/forge_<name>` and answers with where it went.
// No `tracing` line: the argument is the private key.
#[tauri::command]
pub async fn cmd_save_ssh_key(name: String, private_key: String) -> Result<String, BridgeError> {
    remote::save_private_key(&name, &private_key).map_err(|e| BridgeError::new("SSH_KEY_SAVE_FAILED", e))
}

/// Forgets the saved server and restarts the app back onto the local one.
#[tauri::command]
pub async fn cmd_disconnect_remote(app: tauri::AppHandle) -> Result<(), BridgeError> {
    remote::clear(&resolve_tendril_home())
        .map_err(|e| BridgeError::new("REMOTE_SAVE_FAILED", e))?;
    restart_soon(app);
    Ok(())
}

/// The bridges are wired once at startup, so switching servers is a restart. Deferred so the
/// command can answer first and the webview is not torn down mid-call.
fn restart_soon(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        if std::env::var_os("TENDRIL_DESKTOP_TOKEN").is_some() {
            // Keep the new process under the release supervisor.
            app.exit(75);
        } else {
            app.restart();
        }
    });
}
