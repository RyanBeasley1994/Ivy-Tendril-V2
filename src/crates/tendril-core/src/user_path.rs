//! Make the per-user tool directories visible to a daemon that was started without them.
//!
//! The background service is started by launchd (or systemd), which hands it a bare
//! `/usr/bin:/bin:/usr/sbin:/sbin`. Every agent CLI Tendril drives — `claude`, `codex`, `gemini`,
//! `gh`, and the `node` most of them run on — is normally installed under the user's home or
//! Homebrew, so the service reported "claude not found on PATH" for a CLI the same user could run in
//! any terminal. Agent detection and agent launch both resolve through the process `PATH`
//! ([`crate::tunnel::installer::find_on_path`], `agents::providers::agent_path`), so the fix is to
//! extend that `PATH` once, at startup.
//!
//! Directories are only *appended*, and only when they exist and are not already listed, so a
//! `PATH` that already finds a tool keeps finding the same one: a terminal-launched `tendril` sees
//! no change at all.

#[cfg(unix)]
use std::ffi::OsString;
#[cfg(unix)]
use std::path::{Path, PathBuf};

/// Directories under `$HOME` where agent CLIs and their runtimes are commonly installed.
#[cfg(unix)]
const HOME_RELATIVE_DIRS: &[&str] = &[
    ".local/bin",
    ".cargo/bin",
    ".bun/bin",
    ".volta/bin",
    ".npm-global/bin",
    "bin",
];

/// System-wide package-manager prefixes a login shell adds but launchd does not.
#[cfg(unix)]
const ABSOLUTE_DIRS: &[&str] = &[
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
];

/// Extends this process's `PATH` with the user tool directories it is missing.
///
/// Call it first thing in `main`, before any thread (the async runtime included) is started:
/// it writes the process environment.
pub fn extend_process_path() {
    #[cfg(unix)]
    {
        let inherited = std::env::var_os("PATH");
        let home = std::env::var_os("HOME")
            .filter(|h| !h.is_empty())
            .map(PathBuf::from);
        if let Some(path) = extended_path(inherited.as_deref(), home.as_deref(), |p| p.is_dir()) {
            std::env::set_var("PATH", path);
        }
    }
}

/// The `PATH` to use: `inherited` with each candidate directory that `exists` and is not already
/// on it appended in order. `None` when nothing would be added.
#[cfg(unix)]
fn extended_path(
    inherited: Option<&std::ffi::OsStr>,
    home: Option<&Path>,
    exists: impl Fn(&Path) -> bool,
) -> Option<OsString> {
    let mut entries: Vec<PathBuf> = inherited
        .map(|p| std::env::split_paths(p).collect())
        .unwrap_or_default();

    let candidates = home
        .into_iter()
        .flat_map(|h| HOME_RELATIVE_DIRS.iter().map(move |d| h.join(d)))
        .chain(ABSOLUTE_DIRS.iter().map(PathBuf::from));

    let mut added = false;
    for dir in candidates {
        if !entries.contains(&dir) && exists(&dir) {
            entries.push(dir);
            added = true;
        }
    }

    if !added {
        return None;
    }
    std::env::join_paths(entries).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn appends_missing_existing_dirs_after_the_inherited_path() {
        let out = extended_path(
            Some(OsStr::new("/usr/bin:/bin")),
            Some(Path::new("/Users/me")),
            |p| p == Path::new("/Users/me/.local/bin") || p == Path::new("/opt/homebrew/bin"),
        )
        .unwrap();
        assert_eq!(out, "/usr/bin:/bin:/Users/me/.local/bin:/opt/homebrew/bin");
    }

    #[test]
    fn leaves_a_path_that_already_has_everything_alone() {
        let out = extended_path(
            Some(OsStr::new("/opt/homebrew/bin:/usr/bin")),
            Some(Path::new("/Users/me")),
            |p| p == Path::new("/opt/homebrew/bin"),
        );
        assert_eq!(out, None);
    }

    #[test]
    fn never_reorders_an_entry_the_user_already_has() {
        let out = extended_path(
            Some(OsStr::new("/Users/me/.local/bin:/usr/bin")),
            Some(Path::new("/Users/me")),
            |p| p == Path::new("/Users/me/.local/bin") || p == Path::new("/usr/local/bin"),
        )
        .unwrap();
        assert_eq!(out, "/Users/me/.local/bin:/usr/bin:/usr/local/bin");
    }

    #[test]
    fn works_with_no_inherited_path_and_no_home() {
        let out = extended_path(None, None, |p| p == Path::new("/usr/local/bin")).unwrap();
        assert_eq!(out, "/usr/local/bin");
    }
}
