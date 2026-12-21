//! The facts a judge needs, gathered once by the driver instead of by the agent.
//!
//! Judging used to start with ten or so commands (`tendril mission get`, `git log`, `git status`,
//! `git diff --stat`, `tendril plan get`, `tendril evidence list`, reading the summary), each a model
//! turn that re-reads the whole conversation. Every one of those answers is already on disk, so the
//! driver writes them into one file before the judge starts and the judge reads that instead.
//!
//! The packet is **facts, not a verdict**: it never says a milestone passes. The judge still checks
//! each criterion and contract item against the diff, and can run anything it wants; it just no longer
//! spends turns finding out what changed.

use crate::git::service::run_git;
use crate::missions::model::{Milestone, MissionYaml};
use crate::missions::service::{integration_folder, MissionPaths};
use crate::missions::shared_worktree::shared_path;
use crate::plans::evidence::list_evidence;
use crate::plans::reader::read_plan_yaml;
use std::path::{Path, PathBuf};

const MAX_LINES: usize = 40;
const MAX_SUMMARY: usize = 1500;

pub fn path_for(mission_folder: &Path, milestone: &str) -> PathBuf {
    let safe: String = milestone.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    mission_folder.join(format!("judge-{safe}.md"))
}

fn git(args: &[&str], dir: &Path) -> String {
    match run_git(args, dir) {
        Ok((0, out, _)) => out.trim_end().to_string(),
        _ => String::new(),
    }
}

fn limited(text: &str, max: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() <= max {
        return text.to_string();
    }
    format!("{}\n… and {} more lines", lines[..max].join("\n"), lines.len() - max)
}

/// The packet for `milestone_id`, or `None` when the mission has no such milestone.
pub fn build(paths: &MissionPaths, mission: &MissionYaml, milestone_id: &str) -> Option<String> {
    let ms: &Milestone = mission.milestone(milestone_id)?;
    let mut out = String::new();
    out.push_str(&format!("# Judging packet: {} {}\n\n", ms.id, ms.title));
    out.push_str("Facts gathered for you. It is not a verdict: check each criterion and contract item against the diff yourself.\n\n");
    out.push_str(&format!("Attempt {}", ms.attempts.max(1)));
    if let Some(f) = &ms.feedback {
        out.push_str(&format!(". Feedback the last attempt was given:\n> {}\n", f.replace('\n', "\n> ")));
    }
    out.push('\n');

    if !ms.tasks.is_empty() {
        out.push_str("\n## Tasks\n");
        for t in &ms.tasks {
            out.push_str(&format!("- [{}] {} {}{}\n", if t.done { "x" } else { " " }, t.id, t.title, if t.done_when.is_empty() { String::new() } else { format!(" (done when: {})", t.done_when) }));
        }
    }
    if !ms.consumes.is_empty() {
        out.push_str(&format!("\n## Consumes\n{}\n", ms.consumes.join(", ")));
    }
    if !ms.provides.is_empty() {
        out.push_str("\n## Provides\n");
        for p in &ms.provides {
            out.push_str(&format!("- {}\n", p.describe()));
        }
    }
    out.push_str("\n## Acceptance\n");
    for a in &ms.acceptance {
        out.push_str(&format!("- {a}\n"));
    }

    if let Some(integration) = integration_folder(paths, mission) {
        for (repo, base) in &ms.base_commits {
            let tree = shared_path(&integration, Path::new(repo));
            if !tree.is_dir() {
                continue;
            }
            out.push_str(&format!("\n## Changes in {repo}\nWorktree: `{}`. Base commit: `{base}`.\n", tree.display()));
            let log = git(&["log", "--oneline", &format!("{base}..HEAD")], &tree);
            out.push_str(&format!("\nCommits since the base ({}):\n{}\n", log.lines().count(), if log.is_empty() { "none".into() } else { limited(&log, MAX_LINES) }));
            let status = git(&["status", "--porcelain"], &tree);
            out.push_str(&format!("\nUncommitted files: {}\n", if status.is_empty() { "none".to_string() } else { format!("{}\n{}", status.lines().count(), limited(&status, MAX_LINES)) }));
            let stat = git(&["diff", "--stat", base], &tree);
            out.push_str(&format!("\nDiff against the base (committed and uncommitted):\n{}\n", if stat.is_empty() { "empty".into() } else { limited(&stat, MAX_LINES) }));
        }
    }

    if let Some(plan_folder) = ms.plan.as_ref().map(|p| paths.plans_dir.join(p)).filter(|p| p.is_dir()) {
        if let Ok((plan, _)) = read_plan_yaml(&plan_folder) {
            out.push_str(&format!("\n## Plan {}\nPlan folder: `{}`\n", crate::missions::service::folder_name(&plan_folder), plan_folder.display()));
            if plan.verifications.is_empty() {
                out.push_str("Verifications: none defined\n");
            } else {
                out.push_str("Verifications:\n");
                for v in &plan.verifications {
                    out.push_str(&format!("- {}: {}\n", v.name, v.status));
                }
            }
            if !plan.commits.is_empty() {
                out.push_str(&format!("Commits recorded on the plan: {}\n", plan.commits.join(", ")));
            }
        }
        let evidence = list_evidence(&plan_folder);
        if evidence.is_empty() {
            out.push_str("\nEvidence: none captured\n");
        } else {
            out.push_str(&format!("\nEvidence ({} files):\n", evidence.len()));
            for e in evidence.iter().take(10) {
                out.push_str(&format!("- {}{}\n", e.file, if e.caption.is_empty() { String::new() } else { format!(": {}", e.caption) }));
            }
        }
        let reports: Vec<String> = std::fs::read_dir(plan_folder.join("Verification"))
            .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect())
            .unwrap_or_default();
        if !reports.is_empty() {
            out.push_str(&format!("\nVerification reports in `{}/Verification`: {}\n", plan_folder.display(), reports.join(", ")));
        }
        if let Ok(summary) = std::fs::read_to_string(plan_folder.join("Artifacts").join("summary.md")) {
            let clipped: String = summary.trim().chars().take(MAX_SUMMARY).collect();
            out.push_str(&format!("\n## What the executor said (Artifacts/summary.md)\n{clipped}{}\n", if summary.trim().chars().count() > MAX_SUMMARY { "\n…" } else { "" }));
        }
    }
    Some(out)
}

/// Writes the packet beside the mission file and returns where. Best effort: a judge without one just
/// gathers the facts itself, as before.
pub fn write(paths: &MissionPaths, mission_folder: &Path, mission: &MissionYaml, milestone_id: &str) -> Option<PathBuf> {
    let text = build(paths, mission, milestone_id)?;
    let path = path_for(mission_folder, milestone_id);
    crate::fs_lock::write_atomic(&path, text.as_bytes()).ok()?;
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_packet_is_named_per_milestone_and_safe() {
        assert_eq!(path_for(Path::new("/m/00001-X"), "M7"), Path::new("/m/00001-X/judge-M7.md"));
        assert_eq!(path_for(Path::new("/m"), "../../etc").file_name().unwrap(), "judge-etc.md");
    }

    #[test]
    fn long_output_is_cut_with_a_count() {
        let text = (0..100).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let cut = limited(&text, 5);
        assert!(cut.ends_with("… and 95 more lines"));
        assert_eq!(cut.lines().count(), 6);
    }
}
