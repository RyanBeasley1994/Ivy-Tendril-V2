//! Small jobs a manager hands straight to one agent, and the loose ends it has to tie off.
//!
//! A plan job costs a planning run, an execution run under a long promptware, and the project's
//! verifications; a mission costs several of each. For a rename, a config tweak, a one-file fix or a
//! conflict that is most of the bill, and all of it is spent against the same rate limit the manager
//! itself runs on. A **task** is the light way: `tendril manager task --project P "<what to do>"` starts
//! one agent, on the project's worker engine, with nothing but the instruction, in a fresh worktree on
//! its own branch (or in a directory the manager names). When it stops, the manager is woken with what
//! it said and what it left behind.
//!
//! A task is an ordinary chat session, so it persists, streams, shows up in the app, falls back to
//! another agent on a rate limit, and can be sent back for more with its conversation intact.
//!
//! Nothing here merges or ships: landing the branch, pushing it, opening the pull request and removing
//! the worktree stay the manager's to see through. [`loose_ends`] is how the patrol holds it to that,
//! for tasks and for missions alike.

pub(crate) mod captures;
pub(crate) mod progress;

use crate::patrol::Finding;
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tendril_core::chat::execution::ChatTurnOptions;
use tendril_core::git::service::run_git;
use tendril_core::missions::model::{MissionFile, MissionState};
use tokio::sync::Mutex;

/// How much of the worker's last message the manager is shown.
const REPORT_CHARS: usize = 1500;
/// A finished task whose worktree is still there after this long is a loose end.
const UNCLEANED_AFTER_MINUTES: i64 = 30;
/// A task still running after this long is probably stuck.
const STUCK_AFTER_MINUTES: i64 = 45;
/// A worker that has written nothing for this long is hung, and is stopped. Chat turns have no
/// watchdog of their own (a person is normally watching them), and nobody is watching a task. Longer
/// than a job's ten minutes, because a task's worker runs its builds and tests inside the same turn.
pub const SILENT_AFTER: chrono::Duration = chrono::Duration::minutes(20);
/// However busy it looks, a "small job" still going after this long is stopped.
pub const LONGEST: chrono::Duration = chrono::Duration::minutes(120);
/// Completed missions older than this are no longer checked for an unshipped branch.
const MISSION_LOOKBACK_DAYS: i64 = 14;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project: String,
    pub title: String,
    /// The chat session the worker runs in.
    pub session_id: String,
    /// The repository the work belongs to.
    pub repo: String,
    /// Where the worker runs.
    pub dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// `HEAD` of `dir` when the task started, so what it added can be counted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// Whether `dir` is a worktree made for this task (and so removed with it), or somewhere that
    /// already existed and is left alone.
    pub own_worktree: bool,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    /// Why its worker was stopped, when it did not stop by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<String>,
    /// The manager session that asked (a tab or a ticket conversation), so the news goes back to it.
    /// None for the project's main manager.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_session: Option<String>,
}

impl Task {
    pub fn running(&self) -> bool {
        self.finished_at.is_none()
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct TaskFile {
    tasks: Vec<Task>,
    #[serde(default)]
    archived_usage: std::collections::HashMap<String, progress::Usage>,
}

// Serialize checkout claims and cleanup only. Workers run independently after launch.
static CHECKOUT_LOCK: Mutex<()> = Mutex::const_new(());
static FILE_LOCK: Mutex<()> = Mutex::const_new(());

// Roll the worker cost forward in the same atomic write that removes the task.
fn forget_task(home: &Path, file: &mut TaskFile, task: &Task) {
    if let Some(index) = file.tasks.iter().position(|t| t.session_id == task.session_id) {
        file.tasks.remove(index);
        file.archived_usage.entry(task.project.to_ascii_lowercase()).or_default()
            .add(progress::usage(home, &task.session_id));
        let _ = std::fs::remove_file(progress::checklist(home, task));
    }
}

fn path(tendril_home: &Path) -> PathBuf {
    tendril_home.join("manager-tasks.json")
}

fn read(tendril_home: &Path) -> TaskFile {
    std::fs::read_to_string(path(tendril_home))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write(tendril_home: &Path, file: &TaskFile) {
    if let Err(error) = tendril_core::fs_lock::write_atomic(&path(tendril_home), &serde_json::to_vec_pretty(file).unwrap()) {
        tracing::error!("Could not persist manager tasks: {error}");
    }
}

pub(crate) fn active_projects(home: &Path) -> std::collections::HashSet<String> {
    read(home).tasks.into_iter().filter(Task::running).map(|t|t.project.to_ascii_lowercase()).collect()
}

pub fn list(tendril_home: &Path, project: &str) -> Vec<Task> {
    read(tendril_home).tasks.into_iter().filter(|t| t.project.eq_ignore_ascii_case(project)).collect()
}

fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 32 {
            break;
        }
    }
    out.trim_end_matches('-').to_string()
}

/// What a new task branch is cut from: the branch named, or the remote's main branch as it is on the
/// remote right now. Fetched first, so a task never starts from a stale copy of main; the local checkout
/// is only the fallback for a repository with no remote.
fn start_point(repo: &Path, from: Option<&str>) -> String {
    let _ = run_git(&["fetch", "origin", "--prune"], repo);
    if let Some(from) = from.map(str::trim).filter(|f| !f.is_empty()) {
        let remote = format!("origin/{from}");
        // A branch that exists here is used as it is here: it may hold work not pushed yet.
        return if git(repo, &["rev-parse", "--verify", "--quiet", from]).is_some() { from.to_string() } else { remote };
    }
    let main = git(repo, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| "origin/main".to_string());
    if git(repo, &["rev-parse", "--verify", "--quiet", &main]).is_some() { main } else { "HEAD".to_string() }
}

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    match run_git(args, dir) {
        Ok((0, out, _)) => Some(out.trim().to_string()),
        _ => None,
    }
}

fn checkout_root(dir: &Path) -> PathBuf {
    let root = git(dir, &["rev-parse", "--show-toplevel"]).map(PathBuf::from).unwrap_or_else(|| dir.to_owned());
    root.canonicalize().unwrap_or(root)
}

fn check_checkout(tasks: &[Task], dir: &Path) -> Result<(), String> {
    let root = checkout_root(dir);
    for task in tasks.iter().filter(|t| t.running()) {
        let other = checkout_root(Path::new(&task.dir));
        if root == other {
            return Err(format!("Task {} already uses this checkout. Wait for it or start an independent task in a fresh worktree.", task.id));
        }
    }
    Ok(())
}

/// Where a project's agents keep notes and findings: on the daemon's machine, beside the project's
/// other Tendril files, and in no repository, so nothing there is ever committed or pushed.
pub fn notes_dir(tendril_home: &Path, project: &str) -> PathBuf {
    tendril_core::config::get_project_root_dir(tendril_home, project).join("Notes")
}

/// What the worker is told around the manager's instruction.
fn worker_prompt(project: &str, dir: &Path, notes: &Path, branch: Option<&str>, own_worktree: bool, instruction: &str) -> String {
    let place = match (branch, own_worktree) {
        (Some(b), true) => format!("`{}`, a git worktree made for this task on its own branch `{b}`", dir.display()),
        (Some(b), false) => format!("`{}`, on branch `{b}`", dir.display()),
        (None, _) => format!("`{}`", dir.display()),
    };
    format!(
        "You are a worker on project \"{project}\", handed one small task by the project's manager. Nobody is watching this \
session and nobody will answer a question, so decide what you need to and get it done.\n\n\
You are working in {place}. Stay in it: do not change files outside it, do not switch branches, and do not push, merge \
or open a pull request unless the task says to.\n\n\
# The task\n{instruction}\n\n\
# Finishing\n\
Answer routine lookups directly with the result and source. Write a separate report only if requested or needed for handoff.\n\
Notes, findings and write-ups go in `{notes}`, a folder on this machine outside every repository: name the file for the \
date and subject (`2026-11-21-sure-leverage-daily-reset.md`) and say its path in your report. Never put them in the \
repository, never commit them. If the task only asks you to find something out (investigate, check, look up, trace), \
change nothing in the repository and commit nothing.\n\n\
When you change code, run required checks and the smallest test that proves the fix. Expand coverage for concrete risks or failures. Then commit it with a clear message. End with a short report: what you changed, how you \
checked it and what the check showed, and anything you did not do or are not sure of. Say plainly if you could not do it.",
        notes = notes.display(),
    )
}

/// Starts a task and returns it.
pub async fn start(
    state: &AppState,
    project: &str,
    repo: &Path,
    title: &str,
    instruction: &str,
    dir: Option<&str>,
    from: Option<&str>,
    agent: Option<&str>,
    manager_session: Option<String>,
) -> Result<Task, String> {
    if let Some(reason) = tendril_core::missions::portfolio::budget_stop(&state.tendril_home,&state.mission_driver.paths().missions_dir,project) {
        return Err(reason);
    }
    let instruction = instruction.trim();
    if instruction.is_empty() {
        return Err("A task needs an instruction".into());
    }
    let id: String = uuid::Uuid::new_v4().simple().to_string().chars().take(8).collect();
    let title = if title.trim().is_empty() { instruction.chars().take(60).collect::<String>() } else { title.trim().to_string() };

    let (dir, branch, own_worktree) = match dir.map(str::trim).filter(|d| !d.is_empty()) {
        Some(existing) => {
            let dir = PathBuf::from(existing);
            if !dir.is_dir() {
                return Err(format!("{existing} is not a directory"));
            }
            let branch = git(&dir, &["branch", "--show-current"]).filter(|b| !b.is_empty());
            (dir, branch, false)
        }
        None => {
            let dir = tendril_core::config::get_project_root_dir(&state.tendril_home, project).join("Tasks").join(&id);
            let prefix = state.settings_snapshot().settings.git.prefix().to_string();
            let branch = format!("{prefix}task-{id}-{}", slug(&title)).trim_end_matches('-').to_string();
            if let Some(parent) = dir.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let (repo_owned, dir_owned, branch_owned) = (repo.to_path_buf(), dir.clone(), branch.clone());
            let from = from.map(str::to_string);
            tokio::task::spawn_blocking(move || {
                let start = start_point(&repo_owned, from.as_deref());
                // `--no-track`: the new branch must not take the remote main as its upstream, or a bare
                // `git push` from it is aimed at main.
                match run_git(&["worktree", "add", "--no-track", "-b", &branch_owned, &dir_owned.to_string_lossy(), &start], &repo_owned) {
                    Ok((0, _, _)) => Ok(()),
                    Ok((_, _, err)) => Err(format!("Could not make a worktree for the task: {}", err.trim())),
                    Err(e) => Err(e.to_string()),
                }
            })
            .await
            .map_err(|e| e.to_string())??;
            (dir, Some(branch), true)
        }
    };
    let _claim = CHECKOUT_LOCK.lock().await;
    if !own_worktree {
        check_checkout(&read(&state.tendril_home).tasks, &dir)?;
    }
    let base = git(&dir, &["rev-parse", "HEAD"]);

    let engine = tendril_core::agents::project_engine::ProjectEngine::load_effective(&state.tendril_home, project);
    let worker = engine.role("worker").cloned();
    // `--agent claude` / `codex:model:effort` picks this task's agent; without it the project's worker engine runs it.
    let (agent_id, model, effort) = match agent.map(str::trim).filter(|a| !a.is_empty()) {
        Some(spec) => {
            let mut parts = spec.splitn(3, ':').map(str::trim);
            let id = parts.next().unwrap_or_default().to_ascii_lowercase();
            if !tendril_core::agents::catalog::all_agents().iter().any(|a| a.id == id) {
                return Err(format!("Unknown agent '{id}'. Use an agent id such as claude or codex, optionally as agent:model:effort"));
            }
            let model = parts.next().filter(|m| !m.is_empty()).map(str::to_string);
            let effort = parts.next().filter(|e| !e.is_empty()).map(str::to_string);
            (Some(id), model, effort)
        }
        None => (
            worker.as_ref().map(|w| w.agent.clone()),
            worker.as_ref().and_then(|w| w.model.clone()),
            worker.as_ref().and_then(|w| w.effort.clone()),
        ),
    };
    let session = state
        .chat_manager
        .create_session(Some(format!("Task · {title}")), agent_id, model, effort, None)
        .await
        .map_err(|e| e.to_string())?;

    let task = Task {
        id,
        project: project.to_string(),
        title,
        session_id: session.id.clone(),
        repo: repo.to_string_lossy().to_string(),
        dir: dir.to_string_lossy().to_string(),
        branch,
        base,
        own_worktree,
        created_at: chrono::Utc::now().to_rfc3339(),
        finished_at: None,
        stopped: None,
        manager_session,
    };
    let notes = notes_dir(&state.tendril_home, project);
    let _ = std::fs::create_dir_all(&notes);
    let mut prompt = worker_prompt(project, &dir, &notes, task.branch.as_deref(), own_worktree, instruction);
    prompt.push_str(&tendril_core::project_memory::turn_context(&state.tendril_home, project, instruction));
    if let Err(e) = run_turn(state, &task, &prompt).await {
        // Nothing ran, so nothing can be lost: take the worktree and branch made a moment ago back out.
        if own_worktree {
            let _ = run_git(&["worktree", "remove", "--force", &task.dir], repo);
            if let Some(branch) = &task.branch {
                let _ = run_git(&["branch", "-D", branch], repo);
            }
        }
        return Err(e);
    }
    let _guard = FILE_LOCK.lock().await;
    let mut file = read(&state.tendril_home);
    file.tasks.push(task.clone());
    write(&state.tendril_home, &file);
    Ok(task)
}

/// Whether a task is about something a person sees, which is what the browser-capture rules are for.
/// Everything else is spared that paragraph on every turn of its session.
fn looks_like_ui_work(prompt: &str) -> bool {
    let text = prompt.to_ascii_lowercase();
    ["browser", "screenshot", "playwright", "frontend", "front-end", " ui ", "ui:", "visual", "css", "layout", "dashboard", "portal", "modal", "render"]
        .iter()
        .any(|k| text.contains(k))
}

async fn run_turn(state: &AppState, task: &Task, prompt: &str) -> Result<(), String> {
    let captures = tendril_core::config::get_project_root_dir(&state.tendril_home, &task.project)
        .join("TaskEvidence").join(&task.id).join("Artifacts");
    let checklist = progress::checklist(&state.tendril_home, task);
    let _ = std::fs::create_dir_all(checklist.parent().unwrap());
    // A continuation has a fresh scope. Do not show completion from its previous turn.
    let _ = std::fs::remove_file(&checklist);
    let prompt = format!(
        "{prompt}\n\nFor a single lookup or one-step check, answer directly. For multi-step work keep a live checklist in `{}` outside the repo with 2-5 short steps including verification, one per line as - [ ] title. Change each to - [x] title only after doing it. Leave blocked checks open. No secrets, user data, commands or logs in titles. If the file is unavailable continue the task.\n\nStay within scope. Reuse current evidence for unchanged inputs. Group independent reads. Run independent checks together only where isolated. For slow tests use the runner’s completion signal or one bounded wait for the batch. Collect exit statuses and failure excerpts together. Avoid repeated log tails, polling loops and wait narration. Never restart a check just because it is quiet. Stop once the requested outcome and required checks are satisfied. Avoid unrelated cleanup and speculative edge cases. If the same step fails twice with the same cause, inspect the failure and change approach or report the blocker. Include the exact check and observed result in your report. Distinguish what you verified from what remains uncertain.",
        checklist.display()
    );
    let prompt = if looks_like_ui_work(&prompt) {
        format!("{prompt}\n\nWhen you test in a browser, capture the rendered page at each important checkpoint, including any failure and the result after a fix. Use test data and mask secrets and personal information before capture. Save PNGs under `{captures}` (create it as needed, outside the repository). For a visual change capture matching before and after PNGs at the same viewport. For multi-step flows also save a short WebM recording when supported, using only masked test data. Use unique descriptive names including the step and outcome. Inspect the images and report what they show or why capture was unavailable. Never commit screenshots.",
            captures = captures.display()
        )
    } else {
        prompt
    };
    state
        .chat_manager
        .start_session_turn(
            &task.session_id,
            &prompt,
            ChatTurnOptions { working_directory: Some(PathBuf::from(&task.dir)), ..Default::default() },
        )
        .await
        .map_err(|e| e.to_string())
}

/// Sends a task back to its worker with more to do. The worker keeps its conversation and its checkout.
pub async fn send_back(state: &AppState, project: &str, id: &str, instruction: &str) -> Result<Task, String> {
    resume_task(state, project, id, instruction, None).await
}

fn owned_by(task: &Task, manager: &str) -> bool {
    crate::manager_tabs::belongs_to(&task.project, manager)
        && task.manager_session.as_deref().map_or_else(
            || tendril_core::chat::manager_brief::manager_session_id(&task.project) == manager,
            |owner| owner == manager,
        )
}

pub(crate) fn private_workers(home: &Path, manager: &str) -> Vec<Task> {
    read(home).tasks.into_iter().rev()
        .filter(|t| owned_by(t, manager) && !t.running() && Path::new(&t.dir).is_dir())
        .collect()
}

pub(crate) async fn resume_task(
    state: &AppState, project: &str, id: &str, instruction: &str, private: Option<(&str, String)>,
) -> Result<Task, String> {
    if let Some(reason) = tendril_core::missions::portfolio::budget_stop(&state.tendril_home,&state.mission_driver.paths().missions_dir,project) {
        return Err(reason);
    }
    let _claim = CHECKOUT_LOCK.lock().await;
    let task = list(&state.tendril_home, project)
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("No task {id} in project {project}"))?;
    if task.running() {
        return Err(format!("Task {id} is still running; you are woken when it finishes"));
    }
    if !Path::new(&task.dir).is_dir() {
        return Err(format!("Task {id}'s checkout is gone; start a new task instead"));
    }
    check_checkout(&read(&state.tendril_home).tasks, Path::new(&task.dir))?;
    if let Some((manager, value)) = private {
        if !owned_by(&task, manager) {
            return Err("Worker belongs to another manager".into());
        }
        let _ = std::fs::remove_file(progress::checklist(&state.tendril_home, &task));
        state.chat_manager.start_private_worker_turn(
            &task.session_id, instruction, value, PathBuf::from(&task.dir)
        ).await.map_err(|_| "Private worker request failed".to_string())?;
    } else {
        let prompt = format!(
            "The manager looked at your work and sent it back:\n\n{}\n\nSame place and scope. Address only the specific gap. For investigation, return the answer and source without repository changes. Commit only requested code changes. Report the delta briefly.",
            instruction.trim()
        );
        run_turn(state, &task, &prompt).await?;
    }
    let _guard = FILE_LOCK.lock().await;
    let mut file = read(&state.tendril_home);
    let now = chrono::Utc::now().to_rfc3339();
    if let Some(t) = file.tasks.iter_mut().find(|t| t.id == id) {
        t.finished_at = None;
        t.stopped = None;
        // The clocks that decide whether it is stuck start again with the new round.
        t.created_at = now.clone();
    }
    write(&state.tendril_home, &file);
    Ok(Task { finished_at: None, stopped: None, created_at: now, ..task })
}

/// What a finished task left in its checkout.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Leftovers {
    pub commits: usize,
    pub uncommitted: usize,
}

fn dirty_count(dir: &Path) -> Option<usize> {
    git(dir, &["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])
        .map(|s| s.lines().count())
}

/// A manager may run a lookup in the project's notes or evidence workspace.
/// Never equate a failed Git inspection with a clean checkout.
fn evidence_workspace(task: &Task, root: &Path) -> bool {
    if task.own_worktree || task.branch.is_some() || task.base.is_some() {
        return false;
    }
    let (Ok(dir), Ok(root)) = (Path::new(&task.dir).canonicalize(), root.canonicalize()) else {
        return false;
    };
    if !dir.is_dir() || !(dir == root || dir.starts_with(root.join("TaskEvidence")) || dir.starts_with(root.join("Notes"))) {
        return false;
    }
    dir.ancestors().all(|path| matches!(path.join(".git").try_exists(), Ok(false)))
        && matches!(run_git(&["rev-parse", "--git-dir"], &dir), Ok((128, _, err)) if err.contains("not a git repository"))
}

/// Failed inspection must never be mistaken for an empty checkout.
fn inspect_checkout(task: &Task) -> Result<(Leftovers, String), &'static str> {
    let dir = Path::new(&task.dir);
    let base = task.base.as_deref().ok_or("unknown starting commit")?;
    let head = git(dir, &["rev-parse", "--verify", "HEAD"]).ok_or("cannot read HEAD")?;
    if task.own_worktree {
        let expected = task.branch.as_deref().ok_or("unknown task branch")?;
        if git(dir, &["branch", "--show-current"]).as_deref() != Some(expected) {
            return Err("the checkout is no longer on the assigned branch");
        }
        if git(dir, &["merge-base", "--is-ancestor", base, &head]).is_none() {
            return Err("the starting commit is no longer an ancestor of HEAD");
        }
    }
    let range = format!("{base}..{head}");
    let commits = git(dir, &["rev-list", "--count", &range])
        .and_then(|n| n.parse().ok()).ok_or("cannot count commits")?;
    let uncommitted = dirty_count(dir).ok_or("cannot read working tree status")?;
    let left = Leftovers { commits, uncommitted };
    if tidied_away(task, &left) {
        if head != base || git(dir, &["status", "--porcelain", "--ignored", "--untracked-files=normal"])
            .is_none_or(|status| !status.is_empty()) {
            return Err("the checkout changed or contains ignored files");
        }
        return Ok((left, String::new()));
    }
    let evidence = if commits == 0 {
        "No new commits to verify.".to_string()
    } else {
        let stats = git(dir, &["diff", "--shortstat", &range]).ok_or("could not inspect the diff")?;
        if stats.is_empty() {
            return Err("commits produced no net change");
        }
        if git(dir, &["diff", "--check", &range]).is_none() {
            return Err("git diff --check failed on the committed changes");
        }
        format!("Committed diff at {head} ({stats}) passed git diff --check. This only checks patch hygiene.")
    };
    Ok((left, evidence))
}

/// A task in a worktree made for it that left nothing behind (a look-up, an investigation): its
/// worktree and branch hold nothing, so they are removed as soon as it stops instead of piling up.
pub fn tidied_away(task: &Task, left: &Leftovers) -> bool {
    task.own_worktree && left.commits == 0 && left.uncommitted == 0
}

/// Git must still see a clean checkout. Compare the branch tip atomically
/// so a commit made after inspection cannot be discarded.
fn remove_empty(task: &Task) -> Result<(), &'static str> {
    let repo = Path::new(&task.repo);
    let branch = task.branch.as_deref().ok_or("missing branch")?;
    let base = task.base.as_deref().ok_or("missing base")?;
    let dir = Path::new(&task.dir);
    if git(dir, &["rev-parse", "--verify", "HEAD"]).as_deref() != Some(base)
        || git(dir, &["branch", "--show-current"]).as_deref() != Some(branch)
    {
        return Err("the task checkout changed after inspection");
    }
    git(repo, &["worktree", "remove", "--", &task.dir]).ok_or("worktree removal failed")?;
    git(repo, &["update-ref", "-d", &format!("refs/heads/{branch}"), base])
        .ok_or("worktree removed but branch deletion failed")?;
    Ok(())
}

/// The message a manager is woken with when a task's worker stops.
pub fn finished_message(task: &Task, report: &str, left: &Leftovers) -> String {
    let report = report.trim();
    let report = if report.is_empty() {
        "(it said nothing: it was cut off, or the daemon restarted under it)".to_string()
    } else if report.chars().count() > REPORT_CHARS {
        format!("{}…", report.chars().take(REPORT_CHARS).collect::<String>())
    } else {
        report.to_string()
    };
    let plural = |n: usize, word: &str| format!("{n} {word}{}", if n == 1 { "" } else { "s" });
    let place = match &task.branch {
        Some(b) => format!("on branch `{b}` in `{}`", task.dir),
        None => format!("in `{}`", task.dir),
    };
    let stopped = match &task.stopped {
        Some(why) => format!(" It did not finish: it was stopped ({why}). What it left may be half done."),
        None => String::new(),
    };
    if tidied_away(task, left) {
        return format!(
            "Task {id} \"{title}\" has stopped.{stopped} Its worker's report:\n\n{report}\n\n\
It changed nothing, so its worktree and branch were removed: the report is the whole result. A report is a claim: check it \
answers what you asked. If it does not, start a new task.",
            id = task.id,
            title = task.title,
        );
    }
    let warn = if left.uncommitted > 0 { " Uncommitted work is not finished work." } else { "" };
    let clean = if task.own_worktree {
        format!(
            " If it is right, push the branch and open its pull request as your standing orders say (or leave it for the pull request the rest of the request goes into); remove its worktree with `tendril manager task-clean --project \"{}\" {}` once it is pushed.",
            task.project, task.id
        )
    } else {
        " If it is right, carry on with whatever it was holding up.".to_string()
    };
    format!(
        "Task {id} \"{title}\" has stopped.{stopped} Its worker's report:\n\n{report}\n\n\
It left {commits} and {files} {place}.{warn} A report is a claim: check what it changed (`git -C {dir} log --stat {base}..HEAD`) against what you asked for.{clean} \
If it is not, send it back with what is wrong: `tendril manager task --project \"{project}\" --continue {id} \"<what to fix>\"`.",
        id = task.id,
        title = task.title,
        commits = plural(left.commits, "commit"),
        files = plural(left.uncommitted, "uncommitted file"),
        dir = task.dir,
        base = task.base.as_deref().map(|b| b.chars().take(10).collect::<String>()).unwrap_or_else(|| "HEAD~1".into()),
        project = task.project,
    )
}

/// Why a running task should be stopped now, if it should: its worker has written nothing for too
/// long, or it has simply gone on too long to be the small job it was handed out as.
pub fn overdue(
    started: chrono::DateTime<chrono::Utc>,
    last_output: chrono::DateTime<chrono::Utc>,
    now: chrono::DateTime<chrono::Utc>,
) -> Option<String> {
    if now - last_output.max(started) >= SILENT_AFTER {
        Some(format!("its worker wrote nothing for {} minutes", SILENT_AFTER.num_minutes()))
    } else if now - started >= LONGEST {
        Some(format!("it had been running for {} minutes", LONGEST.num_minutes()))
    } else {
        None
    }
}

async fn mark_stopped(state: &AppState, id: &str, why: &str) {
    let _guard = FILE_LOCK.lock().await;
    let mut file = read(&state.tendril_home);
    if let Some(t) = file.tasks.iter_mut().find(|t| t.id == id && (t.stopped.is_none() || why == "the manager stopped it")) {
        t.stopped = Some(why.to_string());
    }
    write(&state.tendril_home, &file);
}

/// Stops a running task's worker. The manager is woken with what it left, as for any task that stops.
pub async fn stop(state: &AppState, project: &str, id: &str) -> Result<Task, String> {
    let _claim = CHECKOUT_LOCK.lock().await;
    let task = list(&state.tendril_home, project)
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("No task {id} in project {project}"))?;
    if !task.running() {
        return Err(format!("Task {id} has already stopped"));
    }
    mark_stopped(state, id, "the manager stopped it").await;
    state.chat_manager.cancel_session(&task.session_id).await;
    Ok(task)
}

/// Wakes the manager of every task whose worker has stopped, and marks the task finished. A worker that
/// has hung is stopped first, so it is reported on the next pass instead of running for ever.
pub async fn report_finished(state: &AppState) {
    let running: Vec<Task> = read(&state.tendril_home).tasks.into_iter().filter(Task::running).collect();
    for mut task in running {
        if state.chat_manager.is_generating(&task.session_id).await {
            let now = chrono::Utc::now();
            let started = chrono::DateTime::parse_from_rfc3339(&task.created_at).map(|d| d.with_timezone(&chrono::Utc)).unwrap_or(now);
            let last_output = state.chat_manager.inspect_session(&task.session_id, |s| s.updated_at).await.unwrap_or(started);
            if let Some(why) = overdue(started, last_output, now) {
                tracing::warn!("Stopping task {} of {}: {why}", task.id, task.project);
                mark_stopped(state, &task.id, &why).await;
                state.chat_manager.cancel_session(&task.session_id).await;
            }
            continue;
        }
        // Read again: the reason it was stopped is written after the list above was taken.
        if let Some(fresh) = read(&state.tendril_home).tasks.into_iter().find(|t| t.id == task.id) {
            task.stopped = fresh.stopped;
        }
        // Only the watchdog can trigger one recovery in a task-owned checkout. Never
        // restart an operator stop, an arbitrary command or a worker in a shared directory.
        if task.own_worktree && task.stopped.as_deref().is_some_and(|r| r.starts_with("its worker wrote nothing"))
            && Path::new(&task.dir).is_dir()
            && tendril_core::missions::portfolio::budget_stop(&state.tendril_home, &state.mission_driver.paths().missions_dir, &task.project).is_none()
        {
            let claim = tendril_core::config::get_project_root_dir(&state.tendril_home,&task.project)
                .join("TaskEvidence").join(&task.id);
            let _guard = CHECKOUT_LOCK.lock().await;
            let still_silent = list(&state.tendril_home, &task.project).iter().any(|t|t.id==task.id && t.running() && t.stopped==task.stopped);
            if still_silent && std::fs::create_dir_all(&claim).is_ok() &&
                std::fs::File::create_new(claim.join("recovery.claim")).is_ok() {
                let prompt = "A silent worker was interrupted. Inspect this task's changes, running processes and status first. Continue only unfinished local work. Never repeat an external action, deploy, push, publish or reset. Stop and report if uncertain.";
                if run_turn(state,&task,prompt).await.is_ok() {
                    let _lock = FILE_LOCK.lock().await;
                    let mut file = read(&state.tendril_home);
                    if let Some(t) = file.tasks.iter_mut().find(|t| t.id == task.id) {
                        t.stopped = None;
                        t.created_at = chrono::Utc::now().to_rfc3339();
                    }
                    write(&state.tendril_home,&file);
                    continue;
                }
            }
        }
        let report = state.chat_manager.inspect_session(&task.session_id, |s| {
            s.messages.iter().rev().take_while(|m| m.role != "user")
                .find(|m| m.role == "assistant")
                .map(|m| m.content.chars().take(REPORT_CHARS + 1).collect::<String>())
        }).await.ok().flatten().unwrap_or_default();
        let for_git = task.clone();
        let interrupted = task.stopped.is_some() || report.trim().is_empty();
        let project_root = tendril_core::config::get_project_root_dir(&state.tendril_home, &task.project);
        let inspection = tokio::task::spawn_blocking(move || {
            if interrupted {
                return Err("worker stopped or returned no report");
            }
            if evidence_workspace(&for_git, &project_root) {
                return Ok(None);
            }
            let (left, evidence) = inspect_checkout(&for_git)?;
            if for_git.own_worktree && left.uncommitted > 0 {
                return Err("uncommitted changes remain in the task checkout");
            }
            if tidied_away(&for_git, &left) {
                remove_empty(&for_git)?;
            }
            Ok(Some((left, evidence)))
        }).await.unwrap_or(Err("checkout inspection was interrupted"));
        let (removed, message) = match inspection {
            Ok(None) => (false, format!(
                "Task {} ({}) returned a report from a non-Git workspace. Check the cited evidence against the question. No checkout was inspected. If code changes were requested, verify them in the actual repository before accepting or publishing.\n{}",
                task.id, task.title, report
            )),
            Ok(Some((left, evidence))) => {
                let mut message = finished_message(&task, &report, &left);
                if !evidence.is_empty() {
                    message.push_str(&format!("\n{evidence} Check the relevant diff and existing test evidence for this revision. Run a focused check only for a gap or material risk."));
                }
                (tidied_away(&task, &left), message)
            }
            Err(reason) => (false, format!(
                "Task {} ({}) needs review in {}. {}. {} Do not accept, publish or clean up until you inspect the checkout and verify the result. Worker report follows.\n{}",
                task.id, task.title, task.dir, reason, task.stopped.as_deref().unwrap_or(""), report
            )),
        };
        {
            let _guard = FILE_LOCK.lock().await;
            let mut file = read(&state.tendril_home);
            if removed {
                forget_task(&state.tendril_home, &mut file, &task);
            } else if let Some(t) = file.tasks.iter_mut().find(|t| t.id == task.id) {
                t.finished_at = Some(chrono::Utc::now().to_rfc3339());
            }
            write(&state.tendril_home, &file);
        }
        let Some(manager) = crate::manager_tabs::deliver_to(state, &task.project, task.manager_session.as_deref()).await else {
            continue;
        };
        if let Err(e) = state.chat_manager.notify_event(&manager, &message).await {
            tracing::debug!("Could not tell manager {manager} that task {} finished: {e}", task.id);
        }
    }
}

/// Whether a branch's commits are safe somewhere else, which under a pull-request workflow means on a
/// remote: its own pushed branch, or main once its pull request merged. A branch with nothing of its own
/// (it never moved from where it was cut) is safe too.
fn branch_is_safe(repo: &Path, branch: &str) -> bool {
    git(repo, &["branch", "-r", "--contains", branch]).is_some_and(|out| !out.is_empty())
}

/// Removes a finished task's worktree, and its branch when the commits are safe elsewhere. Returns what
/// it did, in words.
pub async fn clean(state: &AppState, project: &str, id: &str, force: bool) -> Result<String, String> {
    let _claim = CHECKOUT_LOCK.lock().await;
    let task = list(&state.tendril_home, project)
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("No task {id} in project {project}"))?;
    if task.running() {
        return Err(format!("Task {id} is still running"));
    }
    if task.own_worktree {
        check_checkout(&read(&state.tendril_home).tasks, Path::new(&task.dir))?;
    }
    let for_git = task.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let task = for_git;
        if !task.own_worktree {
            return Ok(format!("Task {} forgotten. It ran in {}, which was not made for it and is left as it is.", task.id, task.dir));
        }
        let (repo, dir) = (Path::new(&task.repo), Path::new(&task.dir));
        let mut said = Vec::new();
        if dir.exists() {
            let dirty = dirty_count(dir).ok_or("Cannot verify the worktree status. Inspect the checkout first.")?;
            if dirty > 0 && !force {
                return Err(format!(
                    "Its worktree has {dirty} uncommitted file(s). Send the task back to commit them, or pass --force to throw them away."
                ));
            }
            let dir_text = dir.to_string_lossy();
            let mut args = vec!["worktree", "remove"];
            if force {
                args.push("--force");
            }
            args.push(&dir_text);
            match run_git(&args, repo) {
                Ok((0, _, _)) => said.push("worktree removed".to_string()),
                Ok((_, _, err)) => return Err(format!("Could not remove the worktree: {}", err.trim())),
                Err(e) => return Err(e.to_string()),
            }
        }
        if let Some(branch) = &task.branch {
            if git(repo, &["rev-parse", "--verify", "--quiet", branch]).is_some() {
                if force || branch_is_safe(repo, branch) {
                    let _ = run_git(&["branch", "-D", branch], repo);
                    said.push(format!("branch {branch} deleted"));
                } else {
                    said.push(format!(
                        "branch {branch} KEPT: its commits are on no remote, so deleting it would lose them. Push it first; if its pull request was squash-merged and the remote branch deleted, the work is in main and --force is right"
                    ));
                }
            }
        }
        Ok(format!("Task {}: {}.", task.id, if said.is_empty() { "nothing left to clean".to_string() } else { said.join("; ") }))
    })
    .await
    .map_err(|e| e.to_string())??;
    let _guard = FILE_LOCK.lock().await;
    let mut file = read(&state.tendril_home);
    forget_task(&state.tendril_home, &mut file, &task);
    write(&state.tendril_home, &file);
    Ok(outcome)
}

fn minutes_since(rfc3339: &str, now: chrono::DateTime<chrono::Utc>) -> i64 {
    chrono::DateTime::parse_from_rfc3339(rfc3339)
        .map(|d| (now - d.with_timezone(&chrono::Utc)).num_minutes())
        .unwrap_or(0)
}

/// Tasks that are stuck, or finished and not tidied away.
pub fn task_findings(tasks: &[Task], now: chrono::DateTime<chrono::Utc>) -> Vec<Finding> {
    let mut out = Vec::new();
    for t in tasks {
        match &t.finished_at {
            None => {
                let age = minutes_since(&t.created_at, now);
                if age >= STUCK_AFTER_MINUTES {
                    out.push(Finding {
                        key: format!("task {} running", t.id),
                        text: format!(
                            "task {} \"{}\" has been running for {age} min, far too long for a small task: and it is stopped by the daemon if its worker goes silent for 20: if it should not wait that long, stop it (`tendril manager task-stop --project \"{}\" {}`) and hand out a smaller piece",
                            t.id, t.title, t.project, t.id
                        ),
                    });
                }
            }
            Some(at) if t.own_worktree => {
                let age = minutes_since(at, now);
                if age >= UNCLEANED_AFTER_MINUTES {
                    out.push(Finding {
                        key: format!("task {} uncleaned", t.id),
                        text: format!(
                            "task {} \"{}\" finished {age} min ago and its worktree and branch{} are still there: check it, then push it and open its pull request or send it back, then `tendril manager task-clean --project \"{}\" {}`",
                            t.id,
                            t.title,
                            t.branch.as_deref().map(|b| format!(" `{b}`")).unwrap_or_default(),
                            t.project,
                            t.id
                        ),
                    });
                }
            }
            Some(_) => {}
        }
    }
    out
}

/// Where a finished mission's branch stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BranchFate {
    /// The branch is gone: nothing left to do.
    Gone,
    /// It has commits that are on no remote.
    Unpushed,
    /// Pushed, but no pull request was ever opened from it.
    NoPullRequest,
    /// Its pull request is open: watching that is `watch-pr`'s business.
    Open(u64),
    /// Its pull request merged or closed and the branch is still here.
    Finished(u64, String),
}

/// The loose end a finished mission's branch is, if it is one.
pub fn mission_finding(id: &str, title: &str, branch: &str, integration_plan: Option<&str>, fate: &BranchFate) -> Option<Finding> {
    let text = match fate {
        BranchFate::Gone | BranchFate::Open(_) => return None,
        BranchFate::Unpushed => format!(
            "mission {id} \"{title}\" is completed but its branch `{branch}` has commits that were never pushed: push it and open a pull request, then watch its checks"
        ),
        BranchFate::NoPullRequest => format!(
            "mission {id} \"{title}\" is completed and `{branch}` is pushed, but it has no pull request: open one and watch its checks"
        ),
        BranchFate::Finished(pr, state) => format!(
            "mission {id} \"{title}\": pull request {pr} is {} but branch `{branch}` and its worktree are still here: remove them{}",
            state.to_lowercase(),
            integration_plan.map(|p| format!(" (`tendril plan cleanup {p}`, then delete the local branch)")).unwrap_or_default()
        ),
    };
    let kind = match fate {
        BranchFate::Unpushed => "unpushed",
        BranchFate::NoPullRequest => "no-pr",
        _ => "uncleaned",
    };
    Some(Finding { key: format!("mission {id} {kind}"), text })
}

async fn branch_fate(repo: &Path, branch: &str) -> BranchFate {
    let (repo_owned, branch_owned) = (repo.to_path_buf(), branch.to_string());
    let local = tokio::task::spawn_blocking(move || {
        git(&repo_owned, &["rev-parse", "--verify", "--quiet", &branch_owned])?;
        Some(git(&repo_owned, &["branch", "-r", "--contains", &branch_owned]).is_some_and(|o| !o.is_empty()))
    })
    .await
    .unwrap_or(None);
    let Some(pushed) = local else { return BranchFate::Gone };
    let mut cmd = tokio::process::Command::new("gh");
    cmd.current_dir(repo).args(["pr", "list", "--head", branch, "--state", "all", "--limit", "1", "--json", "number,state"]);
    let prs: Vec<serde_json::Value> = match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => serde_json::from_slice(&out.stdout).unwrap_or_default(),
        // No answer from GitHub is not evidence of anything: say only what git itself showed.
        _ => return if pushed { BranchFate::Open(0) } else { BranchFate::Unpushed },
    };
    match prs.first() {
        Some(pr) => {
            let number = pr["number"].as_u64().unwrap_or(0);
            match pr["state"].as_str().unwrap_or("OPEN") {
                "OPEN" => BranchFate::Open(number),
                state => BranchFate::Finished(number, state.to_string()),
            }
        }
        None if pushed => BranchFate::NoPullRequest,
        None => BranchFate::Unpushed,
    }
}

/// What a project's manager has left untidy: tasks stuck or not cleaned up, and completed missions whose
/// branch was never pushed, never became a pull request, or outlived the one it became.
pub async fn loose_ends(
    state: &AppState,
    project: &str,
    repo: Option<&Path>,
    missions: &[MissionFile],
    now: chrono::DateTime<chrono::Utc>,
) -> Vec<Finding> {
    let mut out = task_findings(&list(&state.tendril_home, project), now);
    let Some(repo) = repo else { return out };
    for f in missions {
        let m = &f.mission;
        if m.state != MissionState::Completed || now - m.updated > chrono::Duration::days(MISSION_LOOKBACK_DAYS) {
            continue;
        }
        let Some(branch) = m.branch.as_deref() else { continue };
        let fate = branch_fate(repo, branch).await;
        out.extend(mission_finding(&f.id, &m.title, branch, m.integration_plan.as_deref(), &fate));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_capture_rules_are_only_for_ui_work() {
        let backend = worker_prompt("Acme", Path::new("/w"), Path::new("/n"), Some("b"), true, "Fix the refund rounding bug in the ledger service");
        assert!(!looks_like_ui_work(&backend), "the worker boilerplate must not read as UI work");
        assert!(looks_like_ui_work("Fix the layout of the checkout page in the browser"));
        assert!(looks_like_ui_work("Take a screenshot of the dashboard"));
    }

    #[test]
    fn capture_retention_protects_live_tasks_and_other_files() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let root = home.join("Projects/Acme/TaskEvidence");
        let now = chrono::Utc::now();
        let old = now - chrono::Duration::days(31);
        let cutoff = now - chrono::Duration::days(30);
        let mut recent = task("bbbbbbbb", true);
        recent.finished_at = Some(now.to_rfc3339());
        let mut expired = task("cccccccc", true);
        expired.finished_at = Some(old.to_rfc3339());
        let keep = [
            "aaaaaaaa/Artifacts/live.png", "bbbbbbbb/Artifacts/recent.png",
            "cccccccc/Artifacts/evidence.json", "cccccccc/recovery.claim",
            "other/Artifacts/file.png", "dddddddd/Artifacts/new.png",
        ];
        let remove = ["cccccccc/Artifacts/screenshots/old.png", "dddddddd/Artifacts/videos/old.webm"];
        for file in keep.iter().chain(remove.iter()) {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let f = std::fs::File::create(path).unwrap();
            if !file.ends_with("new.png") {
                f.set_modified(old.into()).unwrap();
            }
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("aaaaaaaa/Artifacts"), root.join("dddddddd/Artifacts/screenshots")).unwrap();
        std::fs::write(path(home), b"invalid").unwrap();
        assert!(captures::prune(home, cutoff).is_err());
        write(home, &TaskFile { tasks: vec![task("aaaaaaaa", true), recent, expired], ..Default::default() });
        assert_eq!(captures::prune(home, cutoff).unwrap(), 2);
        assert_eq!(captures::prune(home, cutoff).unwrap(), 0);
        for file in keep { assert!(root.join(file).exists(), "{file}"); }
        for file in remove { assert!(!root.join(file).exists(), "{file}"); }
    }

    fn task(id: &str, own_worktree: bool) -> Task {
        Task {
            id: id.into(),
            project: "Acme".into(),
            title: "Rename the flag".into(),
            session_id: "s".into(),
            repo: "/r".into(),
            dir: "/w".into(),
            branch: Some("tendril/task-1-rename-the-flag".into()),
            base: Some("0123456789abcdef".into()),
            own_worktree,
            created_at: chrono::Utc::now().to_rfc3339(),
            finished_at: None,
            stopped: None,
            manager_session: None,
        }
    }

    fn temporary_checkout() -> (tempfile::TempDir, Task) {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        git(root, &["init", "-q", "-b", "main"]).unwrap();
        git(root, &["config", "user.name", "Fixture"]).unwrap();
        git(root, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        git(root, &["config", "commit.gpgsign", "false"]).unwrap();
        git(root, &["commit", "--allow-empty", "-m", "base"]).unwrap();
        let mut t = task("fixture", true);
        t.repo = root.display().to_string();
        t.dir = root.join("worker").display().to_string();
        t.base = git(root, &["rev-parse", "HEAD"]);
        git(root, &["worktree", "add", "-b", t.branch.as_deref().unwrap(), &t.dir]).unwrap();
        (repo, t)
    }

    #[test]
    fn only_known_non_git_workspaces_skip_checkout_review() {
        let root = tempfile::tempdir().unwrap();
        let mut t = Task { branch: None, base: None, dir: root.path().display().to_string(), ..task("lookup", false) };
        assert!(evidence_workspace(&t, root.path()));
        t.own_worktree = true;
        assert!(!evidence_workspace(&t, root.path()));
        t.own_worktree = false;
        let dir = root.path().join("TaskEvidence/run");
        std::fs::create_dir_all(&dir).unwrap();
        t.dir = dir.display().to_string();
        assert!(evidence_workspace(&t, root.path()));
        git(&dir, &["init", "-q"]).unwrap();
        assert!(!evidence_workspace(&t, root.path()));
        assert!(inspect_checkout(&t).is_err());
    }

    #[test]
    fn verify_real_worker_changes_and_reject_failed_checks() {
        let (_repo, mut t) = temporary_checkout();
        let dir = Path::new(&t.dir);
        assert!(tidied_away(&t, &inspect_checkout(&t).unwrap().0));
        std::fs::write(dir.join("demo"), "ok\n").unwrap();
        assert_eq!(inspect_checkout(&t).unwrap().0.uncommitted, 1);
        git(dir, &["add", "demo"]).unwrap();
        git(dir, &["commit", "-m", "good"]).unwrap();
        let (left, evidence) = inspect_checkout(&t).unwrap();
        assert_eq!(left.commits, 1);
        assert!(evidence.contains("passed git diff --check"));
        std::fs::write(dir.join("demo"), "bad   \n").unwrap();
        git(dir, &["commit", "-am", "bad"]).unwrap();
        assert!(inspect_checkout(&t).unwrap_err().contains("diff --check"));
        git(dir, &["checkout", "--detach"]).unwrap();
        assert!(inspect_checkout(&t).unwrap_err().contains("assigned branch"));
        t.dir = dir.join("missing").display().to_string();
        assert!(inspect_checkout(&t).is_err());
    }

    #[test]
    fn cleanup_preserves_a_branch_that_advanced_after_inspection() {
        let (repo, t) = temporary_checkout();
        assert!(tidied_away(&t, &inspect_checkout(&t).unwrap().0));
        let dir = Path::new(&t.dir);
        git(dir, &["commit", "--allow-empty", "-m", "late"]).unwrap();
        let tip = git(dir, &["rev-parse", "HEAD"]).unwrap();
        assert!(remove_empty(&t).is_err());
        assert!(dir.exists());
        assert_eq!(git(repo.path(), &["rev-parse", t.branch.as_deref().unwrap()]), Some(tip));
    }

    #[test]
    fn cleanup_only_removes_an_empty_task_checkout() {
        let (repo, t) = temporary_checkout();
        let dir = Path::new(&t.dir);
        std::fs::write(dir.join(".gitignore"), "local\n").unwrap();
        std::fs::write(dir.join("local"), "private").unwrap();
        git(dir, &["add", ".gitignore"]).unwrap();
        assert!(!tidied_away(&t, &inspect_checkout(&t).unwrap().0));
        assert!(remove_empty(&t).is_err());
        assert!(dir.join("local").is_file());
        let (_second, clean) = temporary_checkout();
        remove_empty(&clean).unwrap();
        assert!(!Path::new(&clean.dir).exists());
        assert!(repo.path().exists());
    }

    #[test]
    fn conflicts_follow_the_git_checkout_across_subdirectories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(git(root, &["init", "-q"]).is_some());
        let sub = root.join("src");
        std::fs::create_dir(&sub).unwrap();
        let mut active = task("busy", false);
        active.dir = root.to_string_lossy().into_owned();
        assert!(check_checkout(&[active.clone()], &sub).unwrap_err().contains("busy"));
        let other = tempfile::tempdir().unwrap();
        assert!(check_checkout(&[active.clone()], other.path()).is_ok());
        active.finished_at = Some(chrono::Utc::now().to_rfc3339());
        assert!(check_checkout(&[active], &sub).is_ok());
    }

    #[test]
    fn the_worker_is_told_where_it_is_and_how_to_finish() {
        let text = worker_prompt("Acme", Path::new("/w"), Path::new("/home/Projects/Acme/Notes"), Some("b"), true, "Rename --foo to --bar");
        assert!(text.contains("Rename --foo to --bar"));
        assert!(text.contains("smallest test that proves the fix"));
        assert!(text.contains("own branch `b`"));
        assert!(text.contains("do not push, merge"));
        assert!(text.contains("commit it with a clear message"));
        assert!(text.contains("go in `/home/Projects/Acme/Notes`") && text.contains("never commit them"), "{text}");
    }

    #[test]
    fn the_manager_is_told_what_was_left_and_to_check_it() {
        let text = finished_message(&task("ab12", true), "Renamed it. Tests pass.", &Leftovers { commits: 1, uncommitted: 2 });
        assert!(text.contains("Renamed it. Tests pass."), "{text}");
        assert!(text.contains("1 commit and 2 uncommitted files"), "{text}");
        assert!(text.contains("Uncommitted work is not finished work"), "{text}");
        assert!(text.contains("A report is a claim"), "{text}");
        assert!(text.contains("tendril manager task-clean --project \"Acme\" ab12"), "{text}");
        assert!(text.contains("--continue ab12"), "{text}");
        // A worker that was cut off says nothing, and the manager is told so rather than shown a blank.
        let cut = finished_message(&task("ab12", false), "  ", &Leftovers::default());
        assert!(cut.contains("it said nothing") && !cut.contains("task-clean"), "{cut}");
        // A look-up that changed nothing has had its worktree and branch removed already.
        let looked = finished_message(&task("ab12", true), "The groups are G1 and G2.", &Leftovers::default());
        assert!(looked.contains("worktree and branch were removed") && !looked.contains("task-clean") && !looked.contains("--continue"), "{looked}");
        assert!(!tidied_away(&task("ab12", false), &Leftovers::default()), "a directory not made for it is left alone");
        assert!(!tidied_away(&task("ab12", true), &Leftovers { commits: 1, uncommitted: 0 }));
        // A long report is clipped.
        let long = finished_message(&task("ab12", true), &"x".repeat(5000), &Leftovers { commits: 1, uncommitted: 0 });
        assert!(long.len() < 3000);
    }

    #[test]
    fn a_silent_or_endless_worker_is_stopped_and_a_working_one_is_not() {
        let now = chrono::Utc::now();
        let ago = |m: i64| now - chrono::Duration::minutes(m);
        assert_eq!(overdue(ago(30), ago(2), now), None, "still writing");
        assert_eq!(overdue(ago(5), ago(5), now), None, "only just started");
        assert!(overdue(ago(40), ago(21), now).unwrap().contains("wrote nothing for 20 minutes"));
        // A session last touched before the task began (a task sent back) is timed from the new start.
        assert_eq!(overdue(ago(3), ago(300), now), None);
        assert!(overdue(ago(121), ago(1), now).unwrap().contains("running for 120 minutes"));
        // The manager is told it did not finish.
        let stopped = Task { stopped: Some("its worker wrote nothing for 20 minutes".into()), ..task("ab12", true) };
        let text = finished_message(&stopped, "", &Leftovers { commits: 0, uncommitted: 116 });
        assert!(text.contains("It did not finish: it was stopped (its worker wrote nothing for 20 minutes)"), "{text}");
        assert!(text.contains("116 uncommitted files"), "{text}");
    }

    #[test]
    fn a_stuck_task_and_an_uncleaned_one_are_loose_ends() {
        let now = chrono::Utc::now();
        let ago = |m: i64| (now - chrono::Duration::minutes(m)).to_rfc3339();
        let fresh = task("1", true);
        let stuck = Task { created_at: ago(60), ..task("2", true) };
        let done_recently = Task { finished_at: Some(ago(5)), ..task("3", true) };
        let done_long_ago = Task { finished_at: Some(ago(90)), ..task("4", true) };
        let borrowed_dir = Task { finished_at: Some(ago(90)), ..task("5", false) };
        let found = task_findings(&[fresh, stuck, done_recently, done_long_ago, borrowed_dir], now);
        assert_eq!(found.len(), 2, "{found:?}");
        assert_eq!(found[0].key, "task 2 running");
        assert_eq!(found[1].key, "task 4 uncleaned");
        assert!(found[1].text.contains("task-clean"));
    }

    #[test]
    fn a_finished_missions_branch_is_a_loose_end_until_it_is_shipped_and_gone() {
        let f = |fate| mission_finding("00007", "Add SSO", "tendril/mission-7", Some("00031-AddSso"), &fate);
        assert!(f(BranchFate::Gone).is_none());
        assert!(f(BranchFate::Open(46)).is_none(), "an open PR is being watched, not nagged about");
        assert!(f(BranchFate::Unpushed).unwrap().text.contains("never pushed"));
        assert!(f(BranchFate::NoPullRequest).unwrap().text.contains("no pull request"));
        let merged = f(BranchFate::Finished(46, "MERGED".into())).unwrap();
        assert!(merged.text.contains("pull request 46 is merged") && merged.text.contains("tendril plan cleanup 00031-AddSso"), "{merged:?}");
        // The key says which loose end, so moving from one to the next is news.
        assert_ne!(f(BranchFate::Unpushed).unwrap().key, f(BranchFate::NoPullRequest).unwrap().key);
    }

    #[test]
    fn branch_names_are_short_and_plain() {
        assert_eq!(slug("Rename --foo to --bar!"), "rename-foo-to-bar");
        assert!(slug(&"word ".repeat(40)).len() <= 32);
        assert_eq!(slug("***"), "");
    }
}
