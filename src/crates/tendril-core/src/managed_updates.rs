//! Installed release binaries are the stable entry points. A supervised child
//! never launches another supervisor. Development and offline use stay local.
use crate::{config::dirs_home, fs_lock::write_atomic};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

const MODULES: &[(&str, &[u8])] = &[
    (
        "launcher.mjs",
        include_bytes!("../../../../tools/releases/launcher.mjs"),
    ),
    (
        "feed.mjs",
        include_bytes!("../../../../tools/releases/feed.mjs"),
    ),
    (
        "mac-bundle.mjs",
        include_bytes!("../../../../tools/releases/mac-bundle.mjs"),
    ),
    (
        "provider.mjs",
        include_bytes!("../../../../tools/releases/provider.mjs"),
    ),
];

fn extract(root: &Path) -> anyhow::Result<PathBuf> {
    let mut hash = Sha256::new();
    for (_, bytes) in MODULES {
        hash.update(bytes);
    }
    let dir = root.join(format!("launcher-{:x}", hash.finalize()));
    for (name, bytes) in MODULES {
        let path = dir.join(name);
        if fs::read(&path).ok().as_deref() != Some(*bytes) {
            write_atomic(&path, bytes)?;
        }
    }
    Ok(dir.join("launcher.mjs"))
}

pub fn enabled() -> bool {
    !cfg!(debug_assertions) && env::var_os("TENDRIL_DISABLE_AUTO_UPDATE").is_none()
}

fn handoff(mut cmd: Command) -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(cmd.exec().into())
    }
    #[cfg(not(unix))]
    std::process::exit(cmd.status()?.code().unwrap_or(1));
}

// Store executables under the OS account, never an arbitrary CLI --home argument.
fn data_dir() -> anyhow::Result<PathBuf> {
    Ok(dirs_home()
        .ok_or_else(|| anyhow::anyhow!("missing home directory"))?
        .join(".local/share"))
}

fn supervise(kind: &str, server: Option<(&Path, u16)>) -> anyhow::Result<()> {
    let data = data_dir()?;
    let node = Command::new("node")
        .arg("-p")
        .arg("process.versions.node.split('.')[0]")
        .output()?;
    anyhow::ensure!(
        node.status.success()
            && String::from_utf8_lossy(&node.stdout)
                .trim()
                .parse::<u32>()?
                >= 22,
        "Node 22+ required"
    );
    let launcher = extract(&data.join("tendril-updater"))?;
    let mut cmd = Command::new("node");
    cmd.arg(launcher)
        .arg("--auto")
        .arg(kind)
        .arg(env::current_exe()?);
    if let Some((home, port)) = server {
        cmd.env("TENDRIL_HOME", home)
            .env("TENDRIL_PORT", port.to_string());
    }
    cmd.args(env::args_os().skip(1));
    handoff(cmd)
}

pub fn desktop() {
    if !enabled()
        || env::var_os("TENDRIL_DESKTOP_TOKEN").is_some()
        || env::args_os().any(|arg| arg == "--check-voice")
    {
        return;
    }
    crate::user_path::extend_process_path();
    if let Err(err) = supervise("desktop", None) {
        eprintln!("Forge update checks unavailable, starting local app: {err}");
    }
}

pub fn server(home: &Path, port: u16) {
    if !enabled() || port == 0 || env::var_os("TENDRIL_RELEASE_TOKEN").is_some() {
        return;
    }
    if let Err(err) = supervise("server", Some((home, port))) {
        eprintln!("Tendril update checks unavailable, starting local server: {err}");
    }
}

pub fn check_cli(check_only: bool) -> anyhow::Result<()> {
    let launcher = extract(&data_dir()?.join("tendril-updater"))?;
    let mut command = Command::new("node");
    command.arg(launcher).args(["--auto", "cli"]);
    if check_only {
        command.arg("--check");
    }
    anyhow::ensure!(command.status()?.success(), "Forge CLI update failed");
    Ok(())
}

// Short commands never wait for the network. A verified update takes effect
// on the next invocation. Keep registration pinned to the stable executable.
pub fn cli() {
    if !enabled()
        || env::var_os("TENDRIL_CLI_CHILD").is_some()
        || env::var_os("TENDRIL_RELEASE_TOKEN").is_some()
        || env::args_os()
            .skip(1)
            .any(|s| s == "serve" || s == "run" || s == "service" || s == "update")
    {
        return;
    }
    let Ok(data) = data_dir() else { return };
    let root = data.join("tendril-cli-nightly");
    let stamp = root.join("last-check");
    let recent = fs::metadata(&stamp)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|time| time.elapsed().ok())
        .is_some_and(|elapsed| elapsed.as_secs() < 300);
    if !recent {
        if let Ok(launcher) = extract(&data.join("tendril-updater")) {
            use std::process::Stdio;
            let _ = write_atomic(&stamp, b"");
            let _ = Command::new("node")
                .arg(launcher)
                .args(["--auto", "cli"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
    let Some(id) = fs::read(root.join("installed.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|state| state["id"].as_u64())
    else {
        return;
    };
    let file = if cfg!(target_os = "macos") {
        "Forge.app/Contents/MacOS/tendril"
    } else if cfg!(windows) {
        "tendril.exe"
    } else {
        "tendril"
    };
    let mut command = Command::new(root.join(id.to_string()).join(file));
    command
        .env("TENDRIL_CLI_CHILD", "1")
        .args(env::args_os().skip(1));
    if let Err(err) = handoff(command) {
        eprintln!("Falling back to local CLI: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn runtime_is_self_contained_and_repairs_an_incomplete_install() {
        let root = tempfile::tempdir().unwrap();
        let file = extract(root.path()).unwrap();
        fs::write(&file, b"incomplete").unwrap();
        assert_eq!(extract(root.path()).unwrap(), file);
        for (name, bytes) in MODULES {
            assert_eq!(fs::read(file.parent().unwrap().join(name)).unwrap(), *bytes);
        }
    }
}
