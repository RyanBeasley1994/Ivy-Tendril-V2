//! Pointing the desktop app at a Tendril daemon on another machine, over SSH and nothing else.
//!
//! Every command reaches the daemon through `daemon::read_master`, which normally reads the local
//! `.master` file. When an SSH connection is saved, [`master_override`] answers in its place, so the
//! whole command surface, the WebSocket bridge and the change stream follow without each one knowing
//! a remote exists.
//!
//! The only credential is an SSH key. The app runs `ssh` with that key, reads the daemon's `.master`
//! file on the server over the same login (its port and per-run secret), and forwards that port to a
//! free local one. The daemon is never published anywhere: there is no address to type, no password
//! kept on disk, and nothing to expose on the internet. Whoever holds an authorised key already has a
//! shell as the daemon's user, so reading the secret that way grants nothing new.
//!
//! The tunnel is supervised: if it drops, or the daemon restarts and its secret changes, the app
//! reconnects by itself. The connection is chosen at startup. Connecting or disconnecting saves the
//! choice and restarts the app, because the bridges are wired up once in `setup`.

use crate::daemon::MasterInfo;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::RwLock;
use std::time::Duration;
use tokio::process::{Child, Command};

const FILE_NAME: &str = "ssh-connection.json";
/// The old address-and-password connection. It is gone; a leftover file is deleted at startup.
const LEGACY_FILE_NAME: &str = "remote-connection.json";
const RETRY_EVERY: Duration = Duration::from_secs(5);
const DEFAULT_SSH_PORT: u16 = 22;

fn default_ssh_port() -> u16 {
    DEFAULT_SSH_PORT
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConnection {
    /// The server's name or address: its tailnet name, or a hostname behind a Cloudflare tunnel.
    pub host: String,
    pub user: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    /// The private key file, as typed (`~/` is expanded when it is used).
    pub key_path: String,
    /// Reach the server through a Cloudflare tunnel with `cloudflared access ssh`.
    #[serde(default)]
    pub cloudflare: bool,
}

#[derive(Debug, Clone)]
struct Active {
    saved: SshConnection,
    /// Where the daemon is on this machine while the tunnel is up.
    local_port: u16,
    secret: String,
    connected: bool,
    last_error: Option<String>,
}

static ACTIVE: RwLock<Option<Active>> = RwLock::new(None);
/// The running `ssh`, so quitting the app can end it rather than leave a forward behind.
static CHILD_PID: AtomicU32 = AtomicU32::new(0);

fn current() -> Option<Active> {
    ACTIVE.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn is_active() -> bool {
    current().is_some()
}

// ---------------------------------------------------------------------------------------------
// Validation and the ssh command line
// ---------------------------------------------------------------------------------------------

/// A host or user is passed to `ssh` as an argument, so it must not be able to look like an option.
fn plain_name(value: &str, what: &str, extra: &[char]) -> Result<String, String> {
    let value = value.trim();
    let ok = !value.is_empty()
        && !value.starts_with('-')
        && value.len() <= 253
        && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' || extra.contains(&c));
    if ok {
        Ok(value.to_string())
    } else {
        Err(format!("Enter the server's {what} using letters, numbers, dots and dashes"))
    }
}

pub fn validate(saved: &SshConnection) -> Result<SshConnection, String> {
    let host = plain_name(&saved.host, "address", &[':'])?;
    let user = plain_name(&saved.user, "user name", &[])?;
    if saved.key_path.trim().is_empty() {
        return Err("Choose the private key file to sign in with".to_string());
    }
    Ok(SshConnection {
        host,
        user,
        port: if saved.port == 0 { DEFAULT_SSH_PORT } else { saved.port },
        key_path: saved.key_path.trim().to_string(),
        cloudflare: saved.cloudflare,
    })
}

fn expand_home(path: &str) -> PathBuf {
    match path.strip_prefix("~/") {
        Some(rest) => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(rest),
        None => PathBuf::from(path),
    }
}

/// `cloudflared` is not on a GUI app's PATH, so look where Homebrew and the packages put it.
fn cloudflared_path() -> Result<String, String> {
    ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared", "/usr/bin/cloudflared"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
        .map(str::to_string)
        .ok_or_else(|| "cloudflared is not installed. Run: brew install cloudflared".to_string())
}

/// The options every `ssh` here shares. Never prompts: a wrong key fails instead of waiting for input.
fn ssh_args(saved: &SshConnection, home: &Path, cloudflared: Option<&str>) -> Result<Vec<String>, String> {
    let key = expand_home(&saved.key_path);
    if !key.is_file() {
        return Err(format!("The key file {} does not exist", key.display()));
    }
    let mut args: Vec<String> = [
        "-o", "BatchMode=yes",
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "ExitOnForwardFailure=yes",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.push("-o".into());
    args.push(format!("UserKnownHostsFile={}", home.join("ssh_known_hosts").display()));
    args.push("-i".into());
    args.push(key.display().to_string());
    args.push("-p".into());
    args.push(saved.port.to_string());
    if saved.cloudflare {
        let path = match cloudflared {
            Some(p) => p.to_string(),
            None => cloudflared_path()?,
        };
        args.push("-o".into());
        args.push(format!("ProxyCommand={path} access ssh --hostname %h"));
    }
    Ok(args)
}

/// What `ssh` said, in words an operator can act on.
pub fn explain_ssh_error(stderr: &str) -> String {
    let last = stderr.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("permission denied") {
        "The server did not accept this key. Authorise it on the server first (the setup steps show the command).".into()
    } else if lower.contains("could not resolve") || lower.contains("name or service not known") {
        "That address does not resolve. Check the name, and that this Mac is on the same Tailscale network.".into()
    } else if lower.contains("connection refused") {
        "The server refused the connection. Is its SSH port right, and is the server running?".into()
    } else if lower.contains("timed out") || lower.contains("no route to host") {
        "The server did not answer. Check the address, and that this Mac can reach it (Tailscale connected?).".into()
    } else if lower.contains("host key verification failed") || lower.contains("remote host identification has changed") {
        "The server's identity changed. If you rebuilt it, remove its line from the app's ssh_known_hosts file and try again.".into()
    } else if lower.contains("no such file") && lower.contains(".master") {
        "Signed in, but the Tendril server is not running there (no .master file).".into()
    } else if last.is_empty() {
        "Could not connect over SSH".into()
    } else {
        format!("SSH failed: {last}")
    }
}

// ---------------------------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------------------------

fn target(saved: &SshConnection) -> String {
    format!("{}@{}", saved.user, saved.host)
}

/// Signs in with the key and reads the daemon's `.master` on the server. This is also the check that
/// the key is authorised, so a wrong key is reported at once.
pub async fn fetch_master(saved: &SshConnection, home: &Path) -> Result<MasterInfo, String> {
    let mut args = ssh_args(saved, home, None)?;
    args.push(target(saved));
    args.push(r#"cat "${TENDRIL_HOME:-$HOME/.tendril}/.master""#.to_string());
    let output = tokio::time::timeout(
        Duration::from_secs(25),
        Command::new("ssh").args(&args).stdin(Stdio::null()).kill_on_drop(true).output(),
    )
    .await
    .map_err(|_| "The server did not answer in time".to_string())?
    .map_err(|e| format!("Could not run ssh: {e}"))?;
    if !output.status.success() {
        return Err(explain_ssh_error(&String::from_utf8_lossy(&output.stderr)));
    }
    crate::daemon::parse_master_json(&String::from_utf8_lossy(&output.stdout))
        .map_err(|_| "Signed in, but the server's .master file is not readable".to_string())
}

/// The local port the tunnel last used. The bridges read the address once at startup, so a reconnect has
/// to come back on the same port or they would keep knocking on a dead one.
static LAST_PORT: AtomicU32 = AtomicU32::new(0);

fn free_port() -> Result<u16, String> {
    let previous = LAST_PORT.load(Ordering::SeqCst) as u16;
    let bind = |port: u16| std::net::TcpListener::bind(("127.0.0.1", port)).and_then(|l| l.local_addr()).map(|a| a.port());
    let port = (previous != 0)
        .then(|| bind(previous).ok())
        .flatten()
        .map_or_else(|| bind(0).map_err(|e| format!("No free local port: {e}")), Ok)?;
    LAST_PORT.store(port as u32, Ordering::SeqCst);
    Ok(port)
}

async fn wait_for_port(port: u16) -> bool {
    for _ in 0..60 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    false
}

/// Brings the tunnel up and returns the running `ssh`. The daemon's port and secret are read first,
/// since the forward needs the port.
async fn connect_once(home: &Path, saved: &SshConnection) -> Result<(Active, Child), String> {
    let master = fetch_master(saved, home).await?;
    let local_port = free_port()?;
    let mut args = ssh_args(saved, home, None)?;
    args.extend(["-N".into(), "-T".into(), "-L".into(), format!("127.0.0.1:{local_port}:127.0.0.1:{}", master.port), target(saved)]);
    let child = Command::new("ssh")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Could not run ssh: {e}"))?;
    CHILD_PID.store(child.id().unwrap_or(0), Ordering::SeqCst);
    let mut child = child;
    if !wait_for_port(local_port).await {
        let _ = child.kill().await;
        return Err("The SSH tunnel did not come up".to_string());
    }
    Ok((Active { saved: saved.clone(), local_port, secret: master.secret, connected: true, last_error: None }, child))
}

fn set_active(active: Active) {
    *ACTIVE.write().unwrap_or_else(|e| e.into_inner()) = Some(active);
}

fn set_error(error: String) {
    if let Some(active) = ACTIVE.write().unwrap_or_else(|e| e.into_inner()).as_mut() {
        active.connected = false;
        active.last_error = Some(error);
    }
}

/// Holds the tunnel up for the life of the app: when `ssh` exits, or the first attempt failed, try
/// again every few seconds. A new connection re-reads the secret, which is per run on the server.
async fn supervise(home: PathBuf, saved: SshConnection, first: Option<(Active, Child)>) {
    let mut running = first;
    loop {
        if let Some((active, mut child)) = running.take() {
            set_active(active);
            let _ = child.wait().await;
            CHILD_PID.store(0, Ordering::SeqCst);
            set_error("The SSH connection dropped. Reconnecting…".to_string());
        }
        tokio::time::sleep(RETRY_EVERY).await;
        match connect_once(&home, &saved).await {
            Ok(up) => running = Some(up),
            Err(e) => {
                tracing::warn!("SSH reconnect failed: {e}");
                set_error(e);
            }
        }
    }
}

/// Ends the tunnel when the app quits, so no forward is left running.
pub fn shutdown() {
    let pid = CHILD_PID.swap(0, Ordering::SeqCst);
    if pid != 0 {
        let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
    }
}

// ---------------------------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------------------------

fn file_path(home: &Path) -> PathBuf {
    home.join(FILE_NAME)
}

pub fn load_saved(home: &Path) -> Option<SshConnection> {
    let text = std::fs::read_to_string(file_path(home)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save(home: &Path, saved: &SshConnection) -> Result<(), String> {
    std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let path = file_path(home);
    let text = serde_json::to_string_pretty(saved).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("Could not save the connection: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn clear(home: &Path) -> Result<(), String> {
    for name in [FILE_NAME, LEGACY_FILE_NAME] {
        match std::fs::remove_file(home.join(name)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Could not remove the saved connection: {e}")),
        }
    }
    Ok(())
}

/// Saves a private key made in the app as `~/.ssh/forge_<name>`, owner-only, and answers with its
/// path. Never overwrites a file that is already there.
pub fn save_private_key(name: &str, private_key: &str) -> Result<String, String> {
    let name: String = name.trim().chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' }).collect();
    if name.is_empty() || !private_key.contains("PRIVATE KEY") {
        return Err("A key needs a name and its private half".to_string());
    }
    let dir = expand_home("~/.ssh");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("forge_{name}"));
    if path.exists() {
        return Err(format!("{} already exists; pick another name", path.display()));
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).map_err(|e| e.to_string())?;
        file.write_all(private_key.as_bytes()).map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    std::fs::write(&path, private_key).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// Activates the saved connection, if there is one. The first attempt is awaited (bounded) so the
/// window's first requests have a server; after that a background task keeps the tunnel up.
pub fn init_at_startup(home: &Path) {
    // The address-and-password connection is gone: forget a saved one rather than ignore it silently.
    let _ = std::fs::remove_file(home.join(LEGACY_FILE_NAME));
    let Some(saved) = load_saved(home) else {
        return;
    };
    tracing::info!("Using remote Tendril server over SSH at {}", target(&saved));
    set_active(Active { saved: saved.clone(), local_port: 0, secret: String::new(), connected: false, last_error: Some("Connecting…".into()) });
    let first = tauri::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(40), connect_once(home, &saved)).await
    });
    let first = match first {
        // Publish the real tunnel now, before `setup` goes on to build the bridges: they read the address
        // once, and the placeholder above has port 0.
        Ok(Ok(up)) => {
            set_active(up.0.clone());
            Some(up)
        }
        Ok(Err(e)) => {
            tracing::warn!("SSH connection failed: {e}");
            set_error(e);
            None
        }
        Err(_) => {
            set_error("The server did not answer in time".to_string());
            None
        }
    };
    let home = home.to_path_buf();
    tauri::async_runtime::spawn(supervise(home, saved, first));
}

/// What `read_master` answers while a connection is active: the forwarded port on this machine and the
/// daemon's own secret. The pid is 0 because there is no local process to watch; the status code
/// paths branch on [`is_active`] before any pid check.
pub fn master_override() -> Option<MasterInfo> {
    let active = current()?;
    Some(MasterInfo {
        port: active.local_port,
        pid: 0,
        secret: active.secret,
        started_at: String::new(),
        host: "127.0.0.1".to_string(),
        scheme: "http".to_string(),
        version: String::new(),
        api_version: 1,
        capabilities: Vec::new(),
    })
}

/// The server's name for messages: `user@host`.
pub fn label() -> Option<String> {
    current().map(|a| target(&a.saved))
}

/// For the webview: where the app is connected, never the key or the secret.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatusDto {
    pub active: bool,
    pub url: Option<String>,
    pub username: Option<String>,
    pub authenticated: bool,
    pub error: Option<String>,
}

pub fn status() -> RemoteStatusDto {
    match current() {
        Some(active) => RemoteStatusDto {
            active: true,
            url: Some(format!("ssh://{}", target(&active.saved))),
            username: Some(active.saved.user),
            authenticated: active.connected,
            error: active.last_error,
        },
        None => RemoteStatusDto { active: false, url: None, username: None, authenticated: false, error: None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(host: &str, user: &str, key: &str) -> SshConnection {
        SshConnection { host: host.into(), user: user.into(), port: 22, key_path: key.into(), cloudflare: false }
    }

    #[test]
    fn a_host_or_user_that_looks_like_an_option_is_refused() {
        assert!(validate(&saved("-oProxyCommand=evil", "dev", "~/.ssh/k")).is_err());
        assert!(validate(&saved("coder", "-x", "~/.ssh/k")).is_err());
        assert!(validate(&saved("co der", "dev", "~/.ssh/k")).is_err());
        assert!(validate(&saved("coder", "dev", "  ")).is_err());
        let ok = validate(&saved(" code.example.dev ", "dev", " ~/.ssh/k ")).unwrap();
        assert_eq!((ok.host.as_str(), ok.port, ok.key_path.as_str()), ("code.example.dev", 22, "~/.ssh/k"));
    }

    #[test]
    fn the_command_line_never_prompts_and_uses_only_the_given_key() {
        let dir = std::env::temp_dir().join(format!("ssh-args-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = dir.join("key");
        std::fs::write(&key, "x").unwrap();
        let mut s = saved("coder", "dev", &key.display().to_string());
        let args = ssh_args(&s, &dir, None).unwrap().join(" ");
        assert!(args.contains("BatchMode=yes") && args.contains("IdentitiesOnly=yes"));
        assert!(args.contains(&format!("-i {}", key.display())) && args.contains("-p 22"));
        assert!(!args.contains("ProxyCommand"));
        s.cloudflare = true;
        let args = ssh_args(&s, &dir, Some("/opt/homebrew/bin/cloudflared")).unwrap().join(" ");
        assert!(args.contains("ProxyCommand=/opt/homebrew/bin/cloudflared access ssh --hostname %h"));
        assert!(ssh_args(&saved("coder", "dev", "/no/such/key"), &dir, None).is_err());
    }

    #[test]
    fn ssh_failures_are_explained() {
        assert!(explain_ssh_error("dev@coder: Permission denied (publickey).").contains("did not accept this key"));
        assert!(explain_ssh_error("ssh: Could not resolve hostname nope").contains("does not resolve"));
        assert!(explain_ssh_error("ssh: connect to host x port 22: Connection refused").contains("refused"));
        assert!(explain_ssh_error("cat: /x/.master: No such file or directory").contains("not running"));
        assert_eq!(explain_ssh_error(""), "Could not connect over SSH");
    }

    #[test]
    fn a_saved_connection_round_trips_and_a_legacy_file_is_cleared() {
        let dir = std::env::temp_dir().join(format!("ssh-save-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = saved("coder", "dev", "~/.ssh/forge_a");
        save(&dir, &s).unwrap();
        assert_eq!(load_saved(&dir), Some(s));
        std::fs::write(dir.join(LEGACY_FILE_NAME), "{}").unwrap();
        clear(&dir).unwrap();
        assert!(load_saved(&dir).is_none() && !dir.join(LEGACY_FILE_NAME).exists());
    }
}
