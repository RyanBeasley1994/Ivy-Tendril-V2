//! Automatic worker captures are separate from curated plan evidence.
use super::{path, TaskFile, CHECKOUT_LOCK};
use chrono::{DateTime, Utc};
use std::{collections::HashSet, fs, io, path::Path, time::Duration};
use tendril_core::plans::evidence::kind_of;

pub(crate) fn spawn(home: std::path::PathBuf) {
    tokio::spawn(async move {
        // Run on startup too, even on hosts restarted every day.
        let mut timer = tokio::time::interval(Duration::from_secs(86400));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            let home = home.clone();
            match tokio::task::spawn_blocking(move || {
                // Prevent a concurrent send-back from reactivating an expired task.
                let _guard = CHECKOUT_LOCK.blocking_lock();
                prune(&home, Utc::now() - chrono::Duration::days(30))
            })
            .await
            {
                Ok(Ok(0)) => (),
                Ok(Ok(count)) => tracing::info!(count, "Removed expired worker captures"),
                Ok(Err(e)) => tracing::warn!("Skipped worker capture cleanup: {e}"),
                Err(e) => tracing::warn!("Worker capture cleanup interrupted: {e}"),
            }
        }
    });
}

fn directory(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())
}

pub(super) fn prune(home: &Path, cutoff: DateTime<Utc>) -> io::Result<usize> {
    let projects = home.join("Projects");
    if !directory(&projects) || !path(home).exists() {
        return Ok(0);
    }
    // A missing or damaged registry cannot establish which tasks are active.
    let registry: TaskFile = serde_json::from_slice(&fs::read(path(home))?)?;
    let protected: HashSet<_> = registry
        .tasks
        .into_iter()
        .filter(|task| {
            !task
                .finished_at
                .as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .is_some_and(|finished| finished < cutoff)
        })
        .map(|t| t.id)
        .collect();

    let mut removed = 0;
    for project in fs::read_dir(projects)?.flatten() {
        let root = project.path().join("TaskEvidence");
        if !directory(&project.path()) || !directory(&root) {
            continue;
        }
        for task in fs::read_dir(root)?.flatten() {
            let id = task.file_name().to_string_lossy().into_owned();
            if id.len() != 8
                || !id.bytes().all(|b| b.is_ascii_hexdigit())
                || protected.contains(&id)
                || !directory(&task.path())
            {
                continue;
            }
            let artifacts = task.path().join("Artifacts");
            if !directory(&artifacts) {
                continue;
            }
            // Finished tasks can disappear from the registry with their checkout.
            // Always check each capture's own timestamp as well.
            for dir in [
                artifacts.join("screenshots"),
                artifacts.join("videos"),
                artifacts,
            ] {
                if !directory(&dir) {
                    continue;
                }
                for entry in fs::read_dir(&dir)?.flatten() {
                    let file = entry.path();
                    if kind_of(&file).is_none() {
                        continue;
                    }
                    let Ok(meta) = fs::symlink_metadata(&file) else {
                        continue;
                    };
                    if meta.is_file()
                        && meta
                            .modified()
                            .is_ok_and(|t| DateTime::<Utc>::from(t) < cutoff)
                    {
                        fs::remove_file(file)?;
                        removed += 1;
                    }
                }
                // Only remove empty directories. Never recurse into other data.
                let _ = fs::remove_dir(dir);
            }
            let _ = fs::remove_dir(task.path());
        }
    }
    Ok(removed)
}
