//! Where a project stands, handed to its manager at the top of every turn.
//!
//! Without it a manager's first move on every wake is to find out what is going on: list the missions,
//! list the jobs, list its tasks, look at the pull requests. Each of those is a tool call that sends the
//! whole turn so far back through the model, and the daemon already knows every answer. So it says them
//! once, in a few lines, and the manager only looks further at what it is about to act on.

use crate::chat::manager_brief::{base_manager_session_id, manager_session_id};
use crate::missions::model::{MilestoneState, MissionState};
use crate::missions::store::{list_missions, missions_dir};
use crate::models::project::SandboxMode;
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::path::Path;

/// Missions shown at most; a project with more live ones than this has `tendril mission list`.
const MAX_MISSIONS: usize = 12;

fn read_json(path: &Path) -> Value {
    std::fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or(Value::Null)
}

fn ago(at: DateTime<Utc>, now: DateTime<Utc>) -> String {
    let minutes = (now - at).num_minutes().max(0);
    match minutes {
        0..=89 => format!("{minutes} min ago"),
        90..=2879 => format!("{} h ago", minutes / 60),
        _ => format!("{} days ago", minutes / 1440),
    }
}

fn parse(at: &Value) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at.as_str()?).ok().map(|d| d.with_timezone(&Utc))
}

/// The project a manager session belongs to, by the session id every manager is given (a ticket
/// conversation belongs to its project's manager).
pub fn project_of(tendril_home: &Path, session_id: &str) -> Option<String> {
    let settings = crate::config::load_config(&crate::config::get_config_path(tendril_home)).ok()?;
    let base = base_manager_session_id(session_id);
    settings.projects.iter().map(|p| p.name.clone()).find(|name| manager_session_id(name) == base)
}

/// Whether the project a manager session belongs to runs its agents without a process sandbox, which
/// is what a project that never set one does. `false` when the project cannot be read.
pub fn runs_unsandboxed(tendril_home: &Path, session_id: &str) -> bool {
    let Ok(settings) = crate::config::load_config(&crate::config::get_config_path(tendril_home)) else {
        return false;
    };
    let base = base_manager_session_id(session_id);
    settings
        .projects
        .iter()
        .find(|p| manager_session_id(&p.name) == base)
        .is_some_and(|p| p.security.effective_sandbox_mode() == SandboxMode::Disabled)
}

/// Resolve the project, sandbox policy, shared repositories and relevant notes from one
/// settings read. An unknown manager keeps the sandbox enabled; an inherited setting means unsandboxed, as it does for workers (a container blocks the sandbox, and `InheritGeneral` left managers on Codex unable to run any command).
pub(crate) fn turn_context(home: &Path, session: &str, query: &str) -> (Option<String>, bool) {
    let Ok(settings) = crate::config::load_config(&crate::config::get_config_path(home)) else {
        return (None, false);
    };
    if session == super::manager_brief::GLOBAL_MANAGER {
        let names: Vec<_> = settings.projects.iter().map(|p| &p.name).collect();
        let roster = serde_json::to_string(&names).unwrap_or_default();
        return (Some(format!("# Configured projects (names only)\n{roster}\n\n")), false);
    }
    let base = base_manager_session_id(session);
    let Some(project) = settings.projects.iter().find(|p| manager_session_id(&p.name) == base) else {
        return (None, false);
    };
    let mut context = snapshot_with_settings(home, &project.name, Utc::now(), Some(&settings));
    // Older tabs and ticket threads may still carry the former size-based briefing.
    context.push_str("\nCurrent PR policy supersedes previous size guidance. One feature per pull request, with no line limit. Keep its tests and documentation together. Separate unrelated changes.\n");
    context.push_str(&crate::project_memory::turn_context(home, &project.name, query));
    (Some(context), project.security.effective_sandbox_mode() != SandboxMode::Enabled)
}

/// The snapshot for `project`, as a prompt section.
pub fn snapshot(tendril_home: &Path, project: &str, now: DateTime<Utc>) -> String {
    let settings = crate::config::load_config(&crate::config::get_config_path(tendril_home)).ok();
    snapshot_with_settings(tendril_home, project, now, settings.as_ref())
}

fn snapshot_with_settings(
    tendril_home: &Path,
    project: &str,
    now: DateTime<Utc>,
    settings: Option<&crate::config::TendrilSettings>,
) -> String {
    let mine = |v: &Value| v["project"].as_str().is_some_and(|p| p.eq_ignore_ascii_case(project));
    let mut lines: Vec<String> = Vec::new();

    let missions = list_missions(&missions_dir(tendril_home));
    let tasks = read_json(&tendril_home.join("manager-tasks.json"));
    if let Some(settings) = settings {
        let loads = crate::missions::portfolio::summarize(settings, &missions, &tasks);
        if let Some(load) = loads.get(project).filter(|l| !l.shared_with.is_empty()) {
            let peers = load.shared_with.iter().cloned().collect::<Vec<_>>().join(", ");
            lines.push(format!("Shared repository activity in {peers}. Check for overlapping work before delegating. Give independent workers separate worktrees."));
        }
    }
    let live: Vec<_> = missions
        .into_iter()
        .filter(|f| f.mission.project.eq_ignore_ascii_case(project))
        .filter(|f| !matches!(f.mission.state, MissionState::Completed | MissionState::Cancelled))
        .collect();
    if !live.is_empty() {
        lines.push("Missions not yet closed:".into());
        for f in live.iter().take(MAX_MISSIONS) {
            let m = &f.mission;
            let passed = m.milestones.iter().filter(|step| step.state == MilestoneState::Passed).count();
            let total = m.milestones.iter().filter(|step| step.state != MilestoneState::Skipped).count();
            let current = m.current_job.as_ref().map(|job| {
                let stage = job.milestone.as_deref().unwrap_or("");
                let title = m.milestones.iter().find(|step| step.id == stage)
                    .map(|step| step.title.chars().take(100).collect::<String>()).unwrap_or_default();
                format!(", job {} {} {stage} {title}", job.job_id, job.step.as_str()).trim_end().to_owned()
            }).unwrap_or_default();
            let reason = m.pause_reason.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(|r| format!(" ({r})")).unwrap_or_default();
            lines.push(format!(
                "- {} \"{}\": {}{reason}, {passed}/{total} milestones passed{current}, last moved {}{}",
                f.id,
                m.title,
                m.state.as_str().to_ascii_lowercase(),
                ago(m.updated, now),
                m.branch.as_deref().map(|b| format!(", branch {b}")).unwrap_or_default(),
            ));
        }
        if live.len() > MAX_MISSIONS {
            lines.push(format!("- and {} more (`tendril mission list --project \"{project}\"`)", live.len() - MAX_MISSIONS));
        }
    }

    let tasks: Vec<&Value> = tasks["tasks"].as_array().map(|a| a.iter().filter(|t| mine(t)).collect()).unwrap_or_default();
    if !tasks.is_empty() {
        lines.push("Tasks:".into());
        for t in tasks {
            let state = match parse(&t["finishedAt"]) {
                Some(at) => format!("finished {}, not cleaned up", ago(at, now)),
                None => format!("running, started {}", parse(&t["createdAt"]).map(|at| ago(at, now)).unwrap_or_default()),
            };
            lines.push(format!(
                "- {} \"{}\": {state}{}",
                t["id"].as_str().unwrap_or("?"),
                t["title"].as_str().unwrap_or(""),
                t["branch"].as_str().map(|b| format!(", branch {b}")).unwrap_or_default(),
            ));
        }
    }

    let watches = read_json(&tendril_home.join("manager-pr-watches.json"));
    let prs: Vec<String> = watches["watches"]
        .as_array()
        .map(|a| a.iter().filter(|w| mine(w)).filter_map(|w| w["pr"].as_u64()).map(|n| n.to_string()).collect())
        .unwrap_or_default();
    if !prs.is_empty() {
        lines.push(format!("Pull requests being watched for you (you are woken when their checks finish): {}", prs.join(", ")));
    }

    let wakes = read_json(&tendril_home.join("manager-wakes.json"));
    for w in wakes["wakes"].as_array().map(|a| a.iter().filter(|w| mine(w)).collect::<Vec<_>>()).unwrap_or_default() {
        let when = parse(&w["dueAt"]).map(|at| (at - now).num_minutes().max(0)).unwrap_or(0);
        lines.push(format!("Wake-up in {when} min: {}", w["note"].as_str().unwrap_or("")));
    }

    let body = if lines.is_empty() {
        "Nothing is in flight: no open missions, no tasks, no watched pull requests, no wake-ups scheduled.".to_string()
    } else {
        lines.join("\n")
    };
    let hosted = crate::project_links::render_for_manager(tendril_home, project);
    format!(
        "# Where the project stands\nFrom the daemon, as of this turn. It is current: do not list missions, tasks or jobs again to confirm it; look further only at the thing you are about to act on.\n{body}\n\n{hosted}---\n\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_shows_active_job_and_passed_count() {
        use crate::missions::model::{MissionJobRef, MissionStep, MissionYaml};
        let home = tempfile::tempdir().unwrap();
        let mut m = MissionYaml::new("History", "Show fills", "Acme");
        m.milestones = serde_json::from_str(r#"[{"id":"M1","title":"Read fills","state":"Passed"},{"id":"M2","title":"Show fills"}]"#).unwrap();
        m.current_job = Some(MissionJobRef {
            job_id: "01110".into(), step: MissionStep::Retry, milestone: Some("M2".into()), agent: None,
        });
        crate::missions::store::create_mission(&missions_dir(home.path()), &m).unwrap();
        let text = snapshot(home.path(), "Acme", Utc::now());
        assert!(text.contains("1/2 milestones passed, job 01110 Retry M2 Show fills"), "{text}");
    }

    #[test]
    fn an_idle_project_says_so_in_one_line() {
        let home = tempfile::tempdir().unwrap();
        let text = snapshot(home.path(), "Acme", Utc::now());
        assert!(text.contains("Nothing is in flight"), "{text}");
        assert!(text.contains("do not list missions, tasks or jobs again"));
        assert!(text.contains("Hosted, as shown on the project page:\n- nothing recorded"), "{text}");
    }

    #[test]
    fn tasks_watches_and_wakes_of_this_project_are_listed_and_others_are_not() {
        let home = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let at = |m: i64| (now + chrono::Duration::minutes(m)).to_rfc3339();
        std::fs::write(
            home.path().join("manager-tasks.json"),
            serde_json::json!({"tasks": [
                {"id": "ab12", "project": "Acme", "title": "Rename flag", "branch": "tendril/task-ab12", "createdAt": at(-10)},
                {"id": "cd34", "project": "acme", "title": "Fix lint", "createdAt": at(-90), "finishedAt": at(-40)},
                {"id": "zz99", "project": "Other", "title": "Not ours", "createdAt": at(-1)},
            ]})
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            home.path().join("manager-pr-watches.json"),
            serde_json::json!({"watches": [{"project": "Acme", "pr": 46}, {"project": "Other", "pr": 7}]}).to_string(),
        )
        .unwrap();
        std::fs::write(
            home.path().join("manager-wakes.json"),
            serde_json::json!({"wakes": [{"project": "Acme", "dueAt": at(14), "note": "deploy 123"}]}).to_string(),
        )
        .unwrap();
        let text = snapshot(home.path(), "Acme", now);
        assert!(text.contains("- ab12 \"Rename flag\": running, started 10 min ago, branch tendril/task-ab12"), "{text}");
        assert!(text.contains("- cd34 \"Fix lint\": finished 40 min ago, not cleaned up"), "{text}");
        assert!(!text.contains("zz99") && !text.contains(" 7"), "{text}");
        assert!(text.contains("checks finish): 46"), "{text}");
        assert!(text.contains("min: deploy 123"), "{text}");
    }

    #[test]
    fn a_manager_is_sandboxed_only_where_its_project_is() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(
            crate::config::get_config_path(home.path()),
            "projects:\n- name: Acme\n- name: Locked\n  securityPreset: Strict\n",
        )
        .unwrap();
        assert!(runs_unsandboxed(home.path(), &manager_session_id("Acme")));
        assert!(!runs_unsandboxed(home.path(), &manager_session_id("Locked")));
        assert!(!runs_unsandboxed(home.path(), &manager_session_id("Unknown")));
    }
}
