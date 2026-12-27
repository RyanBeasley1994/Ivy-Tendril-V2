//! What wakes a project's manager when nobody has messaged it.
//!
//! A manager only runs a turn when it is prompted, so two things have to prompt it:
//!
//! * **Mission state changes.** A mission that needs its approval, pauses, reaches review, completes
//!   or is cancelled is the manager's business. The jobs a mission runs inside itself are not: the
//!   mission driver handles those, and waking the manager for each one only buys a paragraph saying
//!   nothing needs doing.
//! * **Wake-ups it asked for.** `tendril manager wake --in 20m --note "..."` is how a manager keeps a
//!   promise to look at something later (a CI run, a deploy) instead of just saying it will.

use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tendril_core::chat::manager_brief::manager_session_id;
use tendril_core::missions::model::MissionState;
use tendril_core::missions::store::list_missions;
use tokio::sync::Mutex;

const TICK: Duration = Duration::from_secs(10);
/// A wake-up shorter than this is a busy loop in disguise; longer than a week is a forgotten one.
pub const MIN_WAKE_SECONDS: u64 = 30;
pub const MAX_WAKE_SECONDS: u64 = 7 * 24 * 3600;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Wake {
    pub id: String,
    pub project: String,
    /// RFC 3339.
    pub due_at: String,
    pub note: String,
    /// The manager session that asked (a tab or a ticket conversation), so it is the one woken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_session: Option<String>,
    /// A five-field cron expression for a recurring schedule. A wake without one fires once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    /// Minutes east of UTC for the cron's wall clock.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub utc_offset_minutes: i32,
}

fn is_zero(value: &i32) -> bool {
    *value == 0
}

/// Recurring schedules a project may hold. Each one is a prompt that runs forever, so the number is
/// bounded in case something that should not be scheduling them is.
pub const MAX_SCHEDULES_PER_PROJECT: usize = 20;

#[derive(Debug, Default, Serialize, Deserialize)]
struct WakeFile {
    wakes: Vec<Wake>,
}

/// One writer at a time: the route adds, the scheduler removes.
static FILE_LOCK: Mutex<()> = Mutex::const_new(());

fn wakes_path(tendril_home: &Path) -> PathBuf {
    tendril_home.join("manager-wakes.json")
}

fn read_wakes(tendril_home: &Path) -> WakeFile {
    std::fs::read_to_string(wakes_path(tendril_home))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub(crate) fn next_wakes(home: &Path) -> HashMap<String, String> {
    let mut next = HashMap::<String, String>::new();
    for wake in read_wakes(home).wakes {
        let due = next.entry(wake.project.to_ascii_lowercase()).or_insert_with(|| wake.due_at.clone());
        if wake.due_at < *due { *due = wake.due_at; }
    }
    next
}

fn write_wakes(tendril_home: &Path, file: &WakeFile) -> std::io::Result<()> {
    std::fs::write(wakes_path(tendril_home), serde_json::to_vec_pretty(file).unwrap_or_default())
}

/// Schedules a wake-up and returns it.
pub async fn add_wake(
    tendril_home: &Path,
    project: &str,
    after_seconds: u64,
    note: &str,
    manager_session: Option<String>,
) -> std::io::Result<Wake> {
    let seconds = after_seconds.clamp(MIN_WAKE_SECONDS, MAX_WAKE_SECONDS);
    let wake = Wake {
        id: uuid::Uuid::new_v4().to_string(),
        project: project.to_string(),
        due_at: (chrono::Utc::now() + chrono::Duration::seconds(seconds as i64)).to_rfc3339(),
        note: note.trim().to_string(),
        manager_session,
        cron: None,
        utc_offset_minutes: 0,
    };
    let _guard = FILE_LOCK.lock().await;
    let mut file = read_wakes(tendril_home);
    // Two callers can schedule the same check while a manager is being steered.
    // Only coalesce matching notes for the same tab and nearly identical deadlines.
    let due = chrono::DateTime::parse_from_rfc3339(&wake.due_at).expect("generated RFC 3339");
    if let Some(existing) = file.wakes.iter().find(|w| {
        w.project == wake.project && w.manager_session == wake.manager_session
            && !wake.note.is_empty() && w.note == wake.note
            && chrono::DateTime::parse_from_rfc3339(&w.due_at).is_ok_and(|at| {
                at > chrono::Utc::now() && (at - due).num_seconds().abs() < 30
            })
    }) {
        return Ok(existing.clone());
    }
    file.wakes.push(wake.clone());
    write_wakes(tendril_home, &file)?;
    Ok(wake)
}

/// Schedules a recurring wake-up: the manager is prompted with `note` every time `cron` matches.
/// Returns an error message when the expression is invalid, too frequent, or the project is full.
pub async fn add_schedule(
    tendril_home: &Path,
    project: &str,
    cron: &str,
    utc_offset_minutes: i32,
    note: &str,
    manager_session: Option<String>,
) -> Result<Wake, String> {
    let note = note.trim();
    if note.is_empty() {
        return Err("a schedule needs a note saying what to do each time".into());
    }
    if !(-14 * 60..=14 * 60).contains(&utc_offset_minutes) {
        return Err("the UTC offset must be within 14 hours".into());
    }
    let cron = cron.split_whitespace().collect::<Vec<_>>().join(" ");
    let parsed = crate::manager_cron::Cron::parse(&cron)?;
    let next = parsed.next_after(chrono::Utc::now(), utc_offset_minutes).ok_or("that schedule never runs")?;
    let _guard = FILE_LOCK.lock().await;
    let mut file = read_wakes(tendril_home);
    if let Some(existing) = file.wakes.iter().find(|w| {
        w.project == project && w.cron.as_deref() == Some(cron.as_str()) && w.note == note
            && w.manager_session == manager_session && w.utc_offset_minutes == utc_offset_minutes
    }) {
        return Ok(existing.clone());
    }
    let held = file.wakes.iter().filter(|w| w.project == project && w.cron.is_some()).count();
    if held >= MAX_SCHEDULES_PER_PROJECT {
        return Err(format!("{project} already has {held} schedules; remove one first"));
    }
    let wake = Wake {
        id: uuid::Uuid::new_v4().to_string(),
        project: project.to_string(),
        due_at: next.to_rfc3339(),
        note: note.to_string(),
        manager_session,
        cron: Some(cron),
        utc_offset_minutes,
    };
    file.wakes.push(wake.clone());
    write_wakes(tendril_home, &file).map_err(|e| e.to_string())?;
    Ok(wake)
}

/// A project's recurring schedules, soonest first.
pub async fn list_schedules(tendril_home: &Path, project: &str) -> Vec<Wake> {
    let _guard = FILE_LOCK.lock().await;
    let mut schedules: Vec<Wake> = read_wakes(tendril_home)
        .wakes
        .into_iter()
        .filter(|w| w.cron.is_some() && w.project.eq_ignore_ascii_case(project))
        .collect();
    schedules.sort_by(|a, b| a.due_at.cmp(&b.due_at));
    schedules
}

/// Removes a recurring schedule by id (or unique id prefix). Returns whether one was removed.
pub async fn remove_schedule(tendril_home: &Path, project: &str, id: &str) -> Result<bool, String> {
    let _guard = FILE_LOCK.lock().await;
    let mut file = read_wakes(tendril_home);
    let matches: Vec<usize> = file
        .wakes
        .iter()
        .enumerate()
        .filter(|(_, w)| w.cron.is_some() && w.project.eq_ignore_ascii_case(project) && !id.is_empty() && w.id.starts_with(id))
        .map(|(i, _)| i)
        .collect();
    match matches.as_slice() {
        [] => Ok(false),
        [index] => {
            file.wakes.remove(*index);
            write_wakes(tendril_home, &file).map_err(|e| e.to_string())?;
            Ok(true)
        }
        _ => Err(format!("'{id}' matches more than one schedule; give more of the id")),
    }
}

/// Takes every wake that is due out of the file and returns them. A recurring schedule stays, moved to
/// its next run after now: a run missed while the daemon was down fires once, not once per missed run.
async fn take_due(tendril_home: &Path) -> Vec<Wake> {
    let _guard = FILE_LOCK.lock().await;
    let mut file = read_wakes(tendril_home);
    let now = chrono::Utc::now();
    let mut due = Vec::new();
    let mut kept = Vec::new();
    for mut wake in file.wakes.drain(..) {
        let is_due = chrono::DateTime::parse_from_rfc3339(&wake.due_at)
            .map(|d| d.with_timezone(&chrono::Utc) <= now)
            .unwrap_or(true);
        if !is_due {
            kept.push(wake);
            continue;
        }
        due.push(wake.clone());
        let next = wake.cron.as_deref()
            .and_then(|expression| crate::manager_cron::Cron::parse(expression).ok())
            .and_then(|cron| cron.next_after(now, wake.utc_offset_minutes));
        if let Some(next) = next {
            wake.due_at = next.to_rfc3339();
            kept.push(wake);
        }
    }
    if !due.is_empty() {
        file.wakes = kept;
        let _ = write_wakes(tendril_home, &file);
    }
    due
}

/// The mission states a manager has to react to. A cancelled mission is not one: somebody decided that,
/// there is nothing to do about it, and a turn spent saying "noted" is a turn wasted.
fn is_manager_business(state: MissionState) -> bool {
    matches!(
        state,
        MissionState::AwaitingApproval
            | MissionState::Paused
            | MissionState::Review
            | MissionState::Completed
    )
}

/// Why a manager is being told about a mission now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wakeup {
    /// The mission just entered the state.
    Changed,
    /// The daemon (re)started and found the mission already waiting.
    Catchup,
}

fn waits_on_manager(state: MissionState) -> bool {
    matches!(state, MissionState::Paused | MissionState::AwaitingApproval)
}

/// Whether, and why, to tell a manager about a mission this tick.
///
/// A state *change* is the usual reason. One more keeps a stuck mission from being forgotten: a daemon
/// that has just started tells the manager about whatever is already paused or awaiting approval (the
/// transition happened while nobody was listening). A mission still waiting after that is not raised
/// again from here: the patrol ([`crate::patrol`]) lists it, together with everything else that is
/// stuck, in one message and so one turn, and stops after a few unchanged repeats.
fn plan_wakeup(first_pass: bool, previous: Option<MissionState>, now: MissionState) -> Option<Wakeup> {
    if !is_manager_business(now) {
        return None;
    }
    if first_pass {
        return waits_on_manager(now).then_some(Wakeup::Catchup);
    }
    (previous != Some(now)).then_some(Wakeup::Changed)
}

fn wakeup_message(id: &str, title: &str, state: MissionState, reason: Option<&str>, why: Wakeup) -> String {
    let mut message = match why {
        Wakeup::Changed => format!("Mission {id} \"{title}\" {}.", describe(state)),
        Wakeup::Catchup => format!(
            "Mission {id} \"{title}\" {}. (You may have missed this: the daemon restarted while it waited.)",
            describe(state)
        ),
    };
    if state == MissionState::Paused {
        if let Some(reason) = reason.map(str::trim).filter(|r| !r.is_empty()) {
            message.push_str(&format!(" Reason: {reason}."));
        }
        message.push_str(
            " Unstick it yourself unless the operator paused it on purpose or a budget ran out: see \"A paused mission is yours to unstick\" in your briefing.",
        );
    }
    message
}

fn describe(state: MissionState) -> &'static str {
    match state {
        MissionState::AwaitingApproval => "has its milestones planned and is waiting for approval (`tendril mission approve <id>`)",
        MissionState::Paused => "is paused",
        MissionState::Review => "passed validation and is in review: check it against what the operator asked for, then push it, open its pull request and close it, as your standing orders say",
        MissionState::Completed => "is completed: if the request it belongs to has more to do, take the next step; if that was the last of it, check the request's \"done when\" and close it in the Goals memory",
        _ => "changed state",
    }
}

/// The project's manager session, when it has one. Every wake goes through here, so this is also where
/// a manager is given the current briefing: one that is only ever woken by the daemon is never opened in
/// the app, and would otherwise keep the briefing it was created with.
async fn manager_exists(state: &AppState, project: &str) -> Option<String> {
    let id = manager_session_id(project);
    state.chat_manager.inspect_session(&id, |_| ()).await.ok()?;
    crate::routes::projects::refresh_briefing(state, project).await;
    Some(id)
}

/// The prompt that starts a morning briefing turn.
const BRIEFING_PROMPT: &str = "It is briefing time. In two to four short sentences, in your normal voice, tell the operator what finished since yesterday, what is stuck or waiting on them, what you are doing next, and roughly what it has cost. If nothing happened, say so in one line.";
/// A briefing missed by more than this (the daemon was down at the time) is skipped, not sent late.
const BRIEFING_GRACE_MINUTES: i64 = 180;
/// A project whose manager has been quiet this long gets no briefing.
const BRIEFING_ACTIVE_WITHIN_HOURS: i64 = 36;

fn briefing_state_path(home: &Path) -> PathBuf {
    home.join("manager-briefing-state.json")
}

/// Whether a briefing is due now: the wall clock (UTC plus the configured offset) is past the chosen
/// time, within the grace window, and it has not been sent today.
pub fn briefing_due(
    cfg: &crate::push::BriefingConfig,
    now_utc: chrono::DateTime<chrono::Utc>,
    last_sent_date: Option<&str>,
) -> Option<String> {
    let local = now_utc + chrono::Duration::minutes(cfg.utc_offset_minutes as i64);
    let date = local.format("%Y-%m-%d").to_string();
    if last_sent_date == Some(date.as_str()) {
        return None;
    }
    let (h, m) = cfg.time.split_once(':')?;
    let target = chrono::NaiveTime::from_hms_opt(h.trim().parse().ok()?, m.trim().parse().ok()?, 0)?;
    let minutes_past = (local.time() - target).num_minutes();
    (0..=BRIEFING_GRACE_MINUTES).contains(&minutes_past).then_some(date)
}

/// The tool calls the agent harness refused during a turn, read from the turn's recorded stream.
fn refusals_in(raw_stream: &str) -> Vec<tendril_core::jobs::denials::PermissionDenial> {
    let lines: Vec<String> = raw_stream.lines().map(str::to_string).collect();
    tendril_core::jobs::denials::extract_permission_denials(&lines)
}

/// What a manager is told when its commands were refused: which ones, why, and what to do instead.
/// Without this it reports that its shell is "blocked", asks the operator to allow it (which they cannot
/// do), and the work stops there.
fn refusal_message(denials: &[tendril_core::jobs::denials::PermissionDenial]) -> String {
    let shown = tendril_core::jobs::denials::describe_denials(denials).join("; ");
    format!(
        "Your last turn was cut short: these tool calls were refused and did not run: {shown}. \
A command is refused when it is outside your allowed tools or is not one simple command: pipes (`|`), `&&`, `;`, `$(...)`, backticks, redirects (`>`, `2>&1`) and heredocs all count. \
Run each again as a single plain command (pass a long mission goal inline as one quoted `--goal` argument), use the CLI's own filters instead of piping, or delegate the work to a worker. \
Do not ask the operator to allow your shell: they cannot, and you do not need them to. Carry on with what you were asked."
    )
}

/// How many corrections a project's manager gets in a window, so a command that can never succeed is not
/// retried in a loop.
const MAX_CORRECTIONS: u32 = 2;
const CORRECTION_WINDOW: Duration = Duration::from_secs(30 * 60);

fn may_correct(
    history: &mut HashMap<String, (std::time::Instant, u32)>,
    project: &str,
    clock: std::time::Instant,
) -> bool {
    let entry = history.entry(project.to_string()).or_insert((clock, 0));
    if clock.duration_since(entry.0) >= CORRECTION_WINDOW {
        *entry = (clock, 0);
    }
    if entry.1 >= MAX_CORRECTIONS {
        return false;
    }
    entry.1 += 1;
    true
}

/// After a manager's turn: if the harness refused any of its commands, say so in the log and prompt the
/// manager to carry on without them.
async fn correct_refusals(
    state: &AppState,
    project: &str,
    history: &mut HashMap<String, (std::time::Instant, u32)>,
) {
    let manager = manager_session_id(project);
    // A successful follow-up without a stream must not replay an older refusal.
    let Ok(Some(stream)) = state.chat_manager.inspect_session(&manager, |s| {
        let reply = s.messages.iter().rev().find(|m| m.role == "assistant")?;
        if (chrono::Utc::now() - reply.timestamp).num_minutes() > 10 {
            return None;
        }
        reply.raw_stream.clone()
    }).await else { return };
    let denials = refusals_in(&stream);
    if denials.is_empty() {
        return;
    }
    let summary = tendril_core::jobs::denials::describe_denials(&denials).join("; ");
    tracing::warn!("Manager of {project}: tool calls refused: {summary}");
    if !may_correct(history, project, std::time::Instant::now()) {
        return;
    }
    if let Err(e) = state.chat_manager.notify_event(&manager, &refusal_message(&denials)).await {
        tracing::debug!("Could not prompt manager {manager}: {e}");
    }
}

/// One patrol pass over every project that has a manager.
async fn patrol(state: &AppState, patrol_state: &mut crate::patrol::PatrolState) {
    use crate::patrol;
    let settings = tendril_core::config::load_config(&state.config_path).unwrap_or_default();
    if settings.projects.is_empty() {
        return;
    }
    let now = chrono::Utc::now();
    let mut failed = Vec::new();
    for status in [tendril_core::models::JobStatus::Failed, tendril_core::models::JobStatus::Timeout] {
        if let Ok(jobs) = state.job_manager.list_jobs(Some(status), 40).await {
            failed.extend(jobs.into_iter().filter(|j| j.completed_at.is_some_and(|at| now - at <= chrono::Duration::hours(1))));
        }
    }
    let Ok(running) = state.job_manager.list_non_terminal_jobs().await else { return };
    let mut tracked = crate::manager_tasks::active_projects(&state.tendril_home);
    tracked.extend(crate::pr_watch::watched_projects(&state.tendril_home));
    tracked.extend(read_wakes(&state.tendril_home).wakes.into_iter().map(|w| w.project.to_ascii_lowercase()));
    let all_missions = list_missions(&state.mission_driver.paths().missions_dir);

    for project in settings.projects.iter().map(|p| p.name.clone()) {
        let id = manager_session_id(&project);
        let Ok(updated) = state.chat_manager.inspect_session(&id, |s| s.updated_at).await else { continue };
        if state.chat_manager.is_generating(&id).await {
            continue;
        }
        let goals = std::fs::read_to_string(tendril_core::config::get_project_root_dir(&state.tendril_home, &project)
            .join("Memory").join("goals.md")).unwrap_or_default();
        let active: Vec<_> = running.iter().filter(|j| j.project.eq_ignore_ascii_case(&project)).collect();
        let failures: Vec<_> = failed.iter().filter(|j| j.project.eq_ignore_ascii_case(&project)).collect();
        let watch = patrol_state.follow_up.entry(project.clone()).or_default();
        if let Some(message) = watch.check(&goals, &active, &failures, now, std::time::Instant::now()) {
            crate::routes::projects::refresh_briefing(state, &project).await;
            if let Err(e) = state.chat_manager.notify_event(&id, &message).await {
                tracing::debug!("Could not deliver follow-up for {id}: {e}");
            }
            continue;
        }
        let idle_for = now - updated;
        if idle_for < chrono::Duration::minutes(5) { continue; }
        let missions: Vec<_> = all_missions.iter().filter(|f| f.mission.project.eq_ignore_ascii_case(&project)).cloned().collect();
        let live = tracked.contains(&project.to_ascii_lowercase()) || patrol::has_live_work(
            &missions, active.len(),
        );
        let goals = if live { String::new() } else { goals };
        let ready = patrol::ready_goal(&goals);
        let regular = idle_for.to_std().unwrap_or_default() >= patrol::RECENTLY_ACTIVE
            && patrol_state.due(&project, std::time::Instant::now());
        if !regular && !ready { continue; }
        if !regular {
            if patrol_state.goals_due(&project, missions.len(), std::time::Instant::now()) {
                crate::routes::projects::refresh_briefing(state, &project).await;
                let _ = state.chat_manager.notify_event(&id, &patrol::goals_message(&goals)).await;
            }
            continue;
        }
        let project_failed: Vec<_> = failed.iter().filter(|j| j.project.eq_ignore_ascii_case(&project)).cloned().collect();
        let mut found = patrol::findings(&missions, &project_failed, now);
        // What the manager itself has left untidy: tasks not cleaned up, finished missions not shipped.
        let repo = project_repo_dir(state, &project);
        found.extend(crate::manager_tasks::loose_ends(state, &project, repo.as_deref(), &missions, now).await);

        let message = if !found.is_empty() {
            patrol_state.should_raise(&project, &found).then(|| patrol::patrol_message(&found))
        } else {
            patrol_state.should_raise(&project, &found);
            (!goals.trim().is_empty()
                && (ready || idle_for >= patrol::GOALS_AFTER_IDLE)
                && patrol_state.goals_due(&project, missions.len(), std::time::Instant::now()))
            .then(|| patrol::goals_message(&goals))
        };
        if let Some(message) = message {
            crate::routes::projects::refresh_briefing(state, &project).await;
            if let Err(e) = state.chat_manager.notify_event(&id, &message).await {
                tracing::debug!("Could not patrol manager {id}: {e}");
            }
        }
    }
}

/// Whether work that was running in a project has now stopped, remembering for next time whether any
/// is running. True once per stretch of work, not on every idle turn after it.
fn work_finished(had_work: &mut HashMap<String, bool>, project: &str, still_working: bool) -> bool {
    let before = had_work.insert(project.to_string(), still_working).unwrap_or(false);
    before && !still_working
}

/// A manager's turn just ended: decide whether that is worth a push, and send it.
async fn on_turn_end(state: &AppState, project: &str, briefing: bool, had_work: &mut HashMap<String, bool>) {
    let cfg = crate::push::PushConfig::load(&state.tendril_home);
    // Telegram is one more place the same notices go, and the only one a reply can come back from.
    if !cfg.enabled() && !crate::telegram::enabled(&state.tendril_home) {
        return;
    }
    let manager = manager_session_id(project);
    let Ok(Some((content, timestamp, started_by_user))) = state.chat_manager.inspect_session(&manager, |s| {
        let idx = s.messages.iter().rposition(|m| m.role == "assistant")?;
        let reply = &s.messages[idx];
        if reply.content.trim().is_empty() || tendril_core::chat::manager_brief::is_quiet(&reply.content) {
            return None;
        }
        Some((reply.content.clone(), reply.timestamp, idx > 0 && s.messages[idx - 1].role == "user"))
    }).await else { return };
    let seconds = (chrono::Utc::now() - timestamp).num_seconds();
    let text = crate::push::plain(&content);
    if briefing {
        let _ = crate::push::send(&cfg, &format!("{project} · morning briefing"), &crate::push::clip(&text, 900), false).await;
        // Telegram gets only what needs the operator; the briefing is read in the app.
        return;
    }

    let missions: Vec<_> = list_missions(&state.mission_driver.paths().missions_dir)
        .into_iter()
        .filter(|f| f.mission.project.eq_ignore_ascii_case(project))
        .collect();
    let waiting: Vec<_> = missions
        .iter()
        .filter(|f| matches!(f.mission.state, MissionState::AwaitingApproval | MissionState::Paused))
        .collect();
    let running_jobs = state
        .job_manager
        .list_non_terminal_jobs()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|j| j.project.eq_ignore_ascii_case(project))
        .filter(|j| matches!(j.status, tendril_core::models::JobStatus::Running | tendril_core::models::JobStatus::Queued))
        .count();
    let running_tasks = crate::manager_tasks::list(&state.tendril_home, project).iter().filter(|t| t.running()).count();
    let still_working = running_jobs > 0
        || running_tasks > 0
        || missions.iter().any(|f| {
            matches!(f.mission.state, MissionState::Planning | MissionState::Running | MissionState::Validating)
        });
    // "Work complete" is news once: when work that was running has stopped, or when the operator asked
    // for something and this is the answer. A manager woken by the patrol with nothing running, saying
    // again that nothing has changed, has completed nothing, and telling the operator so every twenty
    // minutes is how a notification gets muted.
    let something_finished = work_finished(had_work, project, still_working) || started_by_user;
    // A turn the operator typed and watched finish tells them nothing new. Checked only now, after the
    // record of whether work is running was brought up to date: a quick turn is often the one that
    // starts the work whose end is the news.
    if started_by_user && seconds < crate::push::WATCHED_TURN_SECONDS {
        return;
    }

    match crate::push::classify_turn_end(&content, waiting.len(), still_working) {
        Some(crate::push::TurnOutcome::NeedsYou) => {
            let body = if let Some(question) = crate::push::pending_question(&content) {
                crate::push::clip(&crate::push::plain(&question), 300)
            } else {
                waiting
                    .first()
                    .map(|f| {
                        let what = if f.mission.state == MissionState::Paused { "is paused" } else { "is waiting for approval" };
                        format!("\"{}\" {what}.", f.mission.title)
                    })
                    .unwrap_or_else(|| crate::push::clip(&text, 300))
            };
            let _ = crate::push::send(&cfg, &format!("{project} · needs you"), &body, true).await;
            // Telegram has room for the whole reply, and the operator answers from it.
            crate::telegram::notify(state, project, &format!("{project} · needs you"), content.trim()).await;
        }
        Some(crate::push::TurnOutcome::WorkComplete) if !something_finished => {}
        Some(crate::push::TurnOutcome::WorkComplete) => {
            // Not on Telegram: finished work and pull requests are news there only while the operator is
            // talking to this manager, and then the reply has already been forwarded.
            let _ = crate::push::send(&cfg, &format!("{project} · work complete"), &crate::push::clip(&text, 300), false).await;
        }
        None => {}
    }
}

pub(crate) fn project_repo_dir(state: &AppState, project: &str) -> Option<PathBuf> {
    let settings = tendril_core::config::load_config(&state.config_path).ok()?;
    let home = state.tendril_home.to_string_lossy().to_string();
    settings
        .projects
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(project))
        .and_then(|p| p.repos.first())
        .map(|r| PathBuf::from(tendril_core::config::expand_variables(&r.path, &home)))
}

pub fn spawn_manager_scheduler(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut seen: Option<HashMap<String, MissionState>> = None;
        let mut was_working: HashMap<String, bool> = HashMap::new();
        let mut had_work: HashMap<String, bool> = HashMap::new();
        let mut engine_alerts: HashMap<(String, String), std::time::Instant> = HashMap::new();
        let mut corrections: HashMap<String, (std::time::Instant, u32)> = HashMap::new();
        let mut patrol_state = crate::patrol::PatrolState::default();
        let mut patrol_checked = std::time::Instant::now() - Duration::from_secs(3600);
        let mut engines_checked = std::time::Instant::now() - Duration::from_secs(3600);
        let mut conflicts_checked = std::time::Instant::now() - Duration::from_secs(3600);
        let mut briefing_pending: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut ticker = tokio::time::interval(TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;

            // 1. Mission state changes, plus the catch-up in `plan_wakeup` so a mission that paused while
            //    nobody was listening is not left stuck. One still stuck later is the patrol's (2c).
            let missions = list_missions(&state.mission_driver.paths().missions_dir);
            let mut current = HashMap::with_capacity(missions.len());
            // Batch changes per project so simultaneous transitions take one manager turn.
            let mut changed: std::collections::BTreeMap<String, Vec<String>> = std::collections::BTreeMap::new();
            for file in missions {
                let mission = file.mission;
                let previous = seen.as_ref().and_then(|states| states.get(&file.id)).copied();
                if let Some(why) = plan_wakeup(seen.is_none(), previous, mission.state) {
                    let message = wakeup_message(&file.id, &mission.title, mission.state, mission.pause_reason.as_deref(), why);
                    changed.entry(mission.project).or_default().push(message);
                }
                current.insert(file.id, mission.state);
            }
            // Resolve the destination before batching: ticket and tab conversations
            // must not be forwarded to another manager in the same project.
            let mut batches = std::collections::BTreeMap::<String, Vec<String>>::new();
            for (project, messages) in changed {
                let Some(manager) = manager_exists(&state, &project).await else { continue };
                batches.entry(manager).or_default().extend(messages);
            }
            seen = Some(current);

            for wake in take_due(&state.tendril_home).await {
                let Some(manager) = crate::manager_tabs::deliver_to(&state, &wake.project, wake.manager_session.as_deref()).await else {
                    continue;
                };
                let note = if wake.note.is_empty() { "(no note)" } else { &wake.note };
                let message = match &wake.cron {
                    Some(cron) => format!("Scheduled run (cron `{cron}`): {note}"),
                    None => format!("Wake-up you scheduled for yourself: {note}"),
                };
                let batch = batches.entry(manager).or_default();
                if !batch.contains(&message) {
                    batch.push(message);
                }
            }
            for (manager, messages) in batches {
                if let Err(e) = state.chat_manager.notify_event(&manager, &messages.join("\n\nAlso, while you were busy:\n")).await {
                    tracing::debug!("Could not wake manager {manager}: {e}");
                }
            }

            // 2a. Tasks the managers handed straight to an agent: tell each manager when its worker stops.
            crate::manager_tasks::report_finished(&state).await;

            // 2b. An engine that has gone down shows up as several jobs stopped for silence at once; the
            //     managers it is hurting are told the pattern, not left to rediscover it job by job.
            if engines_checked.elapsed() >= Duration::from_secs(60) {
                engines_checked = std::time::Instant::now();
                // Any job that just failed on a rate limit puts its agent on cooldown, so what starts next
                // (plan jobs outside missions included) is covered by the fallback chain until it resets.
                if let Ok(failed) = state.job_manager.list_jobs(Some(tendril_core::models::JobStatus::Failed), 30).await {
                    let now = chrono::Utc::now();
                    for job in failed.iter().filter(|j| j.completed_at.is_some_and(|at| now - at <= chrono::Duration::minutes(10))) {
                        let texts = [job.reported_failure_reason.as_deref(), job.status_message.as_deref()];
                        if let Some(reason) = tendril_core::missions::rate_limit::detect(texts.into_iter().flatten()) {
                            let from = job.completed_at.unwrap_or(now);
                            tendril_core::agents::cooldown::note_rate_limited(&job.provider, tendril_core::missions::rate_limit::wait_for(&reason, 3, from));
                        }
                    }
                }
                if let Ok(jobs) = state.job_manager.list_jobs(Some(tendril_core::models::JobStatus::Timeout), 60).await {
                    let silent = crate::engine_watch::silent_jobs(&jobs, chrono::Utc::now());
                    for alert in crate::engine_watch::plan_alerts(&silent, &mut engine_alerts, std::time::Instant::now()) {
                        let Some(manager) = manager_exists(&state, &alert.project).await else { continue };
                        if let Err(e) = state.chat_manager.notify_event(&manager, &crate::engine_watch::message(&alert)).await {
                            tracing::debug!("Could not wake manager {manager}: {e}");
                        }
                    }
                }
            }

            // 2b'. A stacked part that could not be moved onto its new base: the manager gets it resolved.
            if conflicts_checked.elapsed() >= Duration::from_secs(60) {
                conflicts_checked = std::time::Instant::now();
                let settings = tendril_core::config::load_config(&state.config_path).unwrap_or_default();
                let plans_dir = tendril_core::config::get_plans_dir_with_settings(&state.tendril_home, Some(&settings));
                for c in tendril_core::plans::stack::take_conflicts(&plans_dir) {
                    let Some(manager) = manager_exists(&state, &c.project).await else { continue };
                    let prs = if c.prs.is_empty() { String::new() } else { format!(" ({})", c.prs.join(", ")) };
                    let message = format!(
                        "A stacked part could not be moved after the part below it merged: plan {}{prs}, branch {} in {}, conflicts rebasing onto {}. It was left as it was. Hand it to a worker on that branch to rebase onto {} and resolve the conflicts, push with --force-with-lease, and point the PR at the new base; then watch its checks. Only if the conflict needs a product decision is it the operator's.",
                        c.plan, c.branch, c.repo, c.onto, c.onto
                    );
                    if let Err(e) = state.chat_manager.notify_event(&manager, &message).await {
                        tracing::debug!("Could not wake manager {manager}: {e}");
                    }
                }
            }

            // 2c. Patrol: a manager that is only ever woken by events or by the operator sits idle while
            //     things stall. Look at each project now and then, wake its manager with whatever is stuck
            //     or loose, and, when nothing is running and it has standing goals, point it at them.
            if patrol_checked.elapsed() >= Duration::from_secs(60) {
                patrol_checked = std::time::Instant::now();
                patrol(&state, &mut patrol_state).await;
            }

            // 3. Pull requests a manager asked to have watched.
            for watch in crate::pr_watch::due_watches(&state.tendril_home).await {
                let Some(dir) = project_repo_dir(&state, &watch.project) else {
                    crate::pr_watch::remove_watch(&state.tendril_home, &watch.id).await;
                    continue;
                };
                let age = chrono::DateTime::parse_from_rfc3339(&watch.created_at)
                    .map(|d| (chrono::Utc::now() - d.with_timezone(&chrono::Utc)).num_seconds())
                    .unwrap_or(0);
                match crate::pr_watch::fetch(&watch, &dir).await {
                    Ok(status) => {
                        if let Some(message) = crate::pr_watch::wake_message(&watch, &status, age) {
                            crate::pr_watch::remove_watch(&state.tendril_home, &watch.id).await;
                            if let Some(manager) = crate::manager_tabs::deliver_to(&state, &watch.project, watch.manager_session.as_deref()).await {
                                if let Err(e) = state.chat_manager.notify_event(&manager, &message).await {
                                    tracing::debug!("Could not wake manager {manager}: {e}");
                                }
                            }
                        }
                    }
                    Err(e) => {
                        tracing::debug!("PR watch {} #{}: {e}", watch.project, watch.pr);
                        // A PR that does not exist will not start to: stop asking after the give-up time.
                        if age >= crate::pr_watch::GIVE_UP_AFTER_SECONDS {
                            crate::pr_watch::remove_watch(&state.tendril_home, &watch.id).await;
                        }
                    }
                }
            }

            // 4. A manager's turn ended: tell the operator if it needs them or the work is complete.
            let settings = tendril_core::config::load_config(&state.config_path).unwrap_or_default();
            for project in settings.projects.iter().map(|p| p.name.clone()) {
                let id = manager_session_id(&project);
                let working = state.chat_manager.is_generating(&id).await;
                let before = was_working.insert(project.clone(), working);
                if before == Some(true) && !working {
                    let briefing = briefing_pending.remove(&project);
                    correct_refusals(&state, &project, &mut corrections).await;
                    if let Ok(Some(activity)) = state.chat_manager.inspect_session(&id, crate::manager_activity::from_turn).await {
                        crate::manager_activity::record(&state.tendril_home, &project, &activity);
                    }
                    on_turn_end(&state, &project, briefing, &mut had_work).await;
                }
            }

            // 5. The morning briefing.
            let push_cfg = crate::push::PushConfig::load(&state.tendril_home);
            if let Some(cfg) = &push_cfg.briefing {
                let last: Option<String> = std::fs::read_to_string(briefing_state_path(&state.tendril_home))
                    .ok()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                    .and_then(|v| v["lastDate"].as_str().map(str::to_string));
                if let Some(date) = briefing_due(cfg, chrono::Utc::now(), last.as_deref()) {
                    let _ = std::fs::write(
                        briefing_state_path(&state.tendril_home),
                        serde_json::json!({ "lastDate": date }).to_string(),
                    );
                    for project in settings.projects.iter().map(|p| p.name.clone()) {
                        let Some(manager) = manager_exists(&state, &project).await else { continue };
                        let recent = state.chat_manager.inspect_session(&manager, |s| s.updated_at)
                            .await
                            .map(|updated| (chrono::Utc::now() - updated).num_hours() < BRIEFING_ACTIVE_WITHIN_HOURS)
                            .unwrap_or(false);
                        if !recent {
                            continue;
                        }
                        briefing_pending.insert(project.clone());
                        if let Err(e) = state.chat_manager.notify_event(&manager, BRIEFING_PROMPT).await {
                            tracing::debug!("Could not start the briefing for {project}: {e}");
                            briefing_pending.remove(&project);
                        }
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn temp_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tendril-wakes-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn duplicate_wakes_share_a_turn_but_separate_tabs_and_deadlines_do_not() {
        let home = tempfile::tempdir().unwrap();
        let schedule = |delay, session| add_wake(home.path(), "Acme", delay, "check CI", session);
        let first = schedule(120, None).await.unwrap();
        assert_eq!(schedule(121, None).await.unwrap().id, first.id);
        assert_ne!(schedule(120, Some("manager-acme--tab-a".into())).await.unwrap().id, first.id);
        assert_ne!(schedule(300, None).await.unwrap().id, first.id);
        assert_eq!(read_wakes(home.path()).wakes.len(), 3);
    }

    #[tokio::test]
    async fn a_wake_is_clamped_and_only_comes_due_when_its_time_arrives() {
        let home = temp_home();
        // Asked for one second: clamped up, so it is not due yet.
        let wake = add_wake(&home, "Acme", 1, "check CI", None).await.unwrap();
        let due_at = chrono::DateTime::parse_from_rfc3339(&wake.due_at).unwrap();
        assert!(due_at > chrono::Utc::now() + chrono::Duration::seconds(20));
        assert!(take_due(&home).await.is_empty());
        assert_eq!(read_wakes(&home).wakes.len(), 1, "an undue wake stays scheduled");

        // One already past is taken exactly once, and the later one is kept.
        let mut file = read_wakes(&home);
        file.wakes.push(Wake {
            id: "past".into(),
            project: "Acme".into(),
            due_at: (chrono::Utc::now() - chrono::Duration::seconds(5)).to_rfc3339(),
            note: "look at the deploy".into(),
            manager_session: None,
            cron: None,
            utc_offset_minutes: 0,
        });
        write_wakes(&home, &file).unwrap();
        let due = take_due(&home).await;
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].note, "look at the deploy");
        assert!(take_due(&home).await.is_empty());
        assert_eq!(read_wakes(&home).wakes.len(), 1);
        let _ = std::fs::remove_dir_all(home);
    }

    #[tokio::test]
    async fn a_recurring_schedule_fires_and_moves_to_its_next_run() {
        let home = temp_home();
        let schedule = add_schedule(&home, "Acme", "0 3 * * *", 0, "check the servers for intrusions", None).await.unwrap();
        assert_eq!(schedule.cron.as_deref(), Some("0 3 * * *"));
        // The same schedule twice is one schedule.
        assert_eq!(add_schedule(&home, "Acme", "0  3 * * *", 0, "check the servers for intrusions", None).await.unwrap().id, schedule.id);
        assert!(take_due(&home).await.is_empty());

        // Make it overdue by two days: it fires once and is rescheduled into the future.
        let mut file = read_wakes(&home);
        file.wakes[0].due_at = (chrono::Utc::now() - chrono::Duration::days(2)).to_rfc3339();
        write_wakes(&home, &file).unwrap();
        let fired = take_due(&home).await;
        assert_eq!(fired.len(), 1);
        assert!(take_due(&home).await.is_empty(), "fires once, not once per missed run");
        let kept = list_schedules(&home, "acme").await;
        assert_eq!(kept.len(), 1);
        assert!(chrono::DateTime::parse_from_rfc3339(&kept[0].due_at).unwrap() > chrono::Utc::now());

        assert!(remove_schedule(&home, "Acme", &schedule.id[..8]).await.unwrap());
        assert!(list_schedules(&home, "Acme").await.is_empty());
        assert!(!remove_schedule(&home, "Acme", "nope").await.unwrap());
        let _ = std::fs::remove_dir_all(home);
    }

    #[tokio::test]
    async fn schedules_are_validated_and_capped() {
        let home = temp_home();
        assert!(add_schedule(&home, "Acme", "* * * * *", 0, "too often", None).await.is_err());
        assert!(add_schedule(&home, "Acme", "not a cron", 0, "x", None).await.is_err());
        assert!(add_schedule(&home, "Acme", "0 3 * * *", 0, "  ", None).await.is_err());
        assert!(add_schedule(&home, "Acme", "0 3 * * *", 20 * 60, "x", None).await.is_err());
        for n in 0..MAX_SCHEDULES_PER_PROJECT {
            add_schedule(&home, "Acme", "0 3 * * *", 0, &format!("job {n}"), None).await.unwrap();
        }
        assert!(add_schedule(&home, "Acme", "0 3 * * *", 0, "one too many", None).await.is_err());
        add_schedule(&home, "Other", "0 3 * * *", 0, "another project", None).await.unwrap();
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn a_mission_that_was_already_waiting_when_the_daemon_started_wakes_its_manager_once() {
        use MissionState::*;
        assert_eq!(plan_wakeup(true, None, Paused), Some(Wakeup::Catchup));
        assert_eq!(plan_wakeup(true, None, AwaitingApproval), Some(Wakeup::Catchup));
        // Finished or running missions are not announced on startup: that would be noise.
        for state in [Running, Planning, Validating, Review, Completed, Cancelled] {
            assert_eq!(plan_wakeup(true, None, state), None, "{state:?}");
        }
    }

    #[test]
    fn a_state_change_wakes_the_manager_and_no_change_does_not() {
        use MissionState::*;
        assert_eq!(plan_wakeup(false, Some(Running), Paused), Some(Wakeup::Changed));
        assert_eq!(plan_wakeup(false, None, Review), Some(Wakeup::Changed), "a new mission");
        // Still waiting is the patrol's to repeat, in one message with everything else that is stuck.
        assert_eq!(plan_wakeup(false, Some(Paused), Paused), None);
        assert_eq!(plan_wakeup(false, Some(Running), Running), None);
    }

    #[test]
    fn the_wake_message_says_why_and_tells_the_manager_to_unstick_a_pause() {
        let paused = wakeup_message("00007", "Add SSO", MissionState::Paused, Some("No agent output for 10 minutes"), Wakeup::Changed);
        assert!(paused.contains("Reason: No agent output for 10 minutes."), "{paused}");
        assert!(paused.contains("Unstick it yourself"), "{paused}");
        let catchup = wakeup_message("00007", "Add SSO", MissionState::AwaitingApproval, None, Wakeup::Catchup);
        assert!(catchup.contains("daemon restarted"), "{catchup}");
        assert!(!catchup.contains("Unstick"), "approval is not a pause: {catchup}");
    }

    #[test]
    fn refused_commands_are_read_off_the_turns_result_event() {
        let stream = [
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"on it"}]}}"#,
            r#"{"type":"result","subtype":"success","permission_denials":[{"tool_name":"Bash","tool_input":{"command":"tendril mission list --json | jq ."}}]}"#,
        ]
        .join("\n");
        let denials = refusals_in(&stream);
        assert_eq!(denials.len(), 1);
        assert_eq!(denials[0].tool_name, "Bash");
        let text = refusal_message(&denials);
        assert!(text.contains("tendril mission list"), "{text}");
        assert!(text.contains("Do not ask the operator to allow your shell"), "{text}");
        assert!(refusals_in(r#"{"type":"result","subtype":"success"}"#).is_empty());
        assert!(refusals_in("").is_empty());
    }

    #[test]
    fn a_manager_is_corrected_a_couple_of_times_then_left_to_it() {
        let mut history = HashMap::new();
        let t = std::time::Instant::now();
        assert!(may_correct(&mut history, "A", t));
        assert!(may_correct(&mut history, "A", t));
        assert!(!may_correct(&mut history, "A", t), "no loop on a command that can never work");
        assert!(may_correct(&mut history, "B", t), "another project is unaffected");
        assert!(may_correct(&mut history, "A", t + CORRECTION_WINDOW + Duration::from_secs(1)), "a fresh window");
    }

    #[test]
    fn work_complete_is_said_once_when_work_stops_and_not_on_every_idle_turn_after() {
        let mut had = HashMap::new();
        assert!(!work_finished(&mut had, "A", false), "nothing was running: nothing completed");
        assert!(!work_finished(&mut had, "A", true), "work started");
        assert!(!work_finished(&mut had, "A", true), "still going");
        assert!(work_finished(&mut had, "A", false), "it stopped: that is the news");
        assert!(!work_finished(&mut had, "A", false), "a patrol turn later, with nothing changed, is not");
        assert!(!work_finished(&mut had, "B", false), "another project is its own story");
    }

    #[test]
    fn only_the_states_a_manager_must_act_on_wake_it() {
        assert!(is_manager_business(MissionState::AwaitingApproval));
        assert!(is_manager_business(MissionState::Paused));
        assert!(is_manager_business(MissionState::Review));
        assert!(!is_manager_business(MissionState::Running));
        assert!(!is_manager_business(MissionState::Validating));
        assert!(!is_manager_business(MissionState::Planning));
        assert!(!is_manager_business(MissionState::Cancelled), "nothing to do about it, so no turn spent on it");
    }

    #[test]
    fn a_briefing_is_due_once_a_day_inside_its_grace_window() {
        use crate::push::BriefingConfig;
        let cfg = BriefingConfig { time: "08:00".into(), utc_offset_minutes: 60 };
        let at = |h: u32, m: u32| chrono::Utc.with_ymd_and_hms(2026, 10, 7, h, m, 0).unwrap();
        // 07:30 UTC is 08:30 local: due, and it names today's local date.
        assert_eq!(briefing_due(&cfg, at(7, 30), None).as_deref(), Some("2026-10-07"));
        // Already sent today.
        assert_eq!(briefing_due(&cfg, at(7, 30), Some("2026-10-07")), None);
        // Before the time, and long after it (the daemon was down): not due.
        assert_eq!(briefing_due(&cfg, at(6, 30), None), None);
        assert_eq!(briefing_due(&cfg, at(12, 0), None), None);
        // A bad time never fires.
        let bad = BriefingConfig { time: "soon".into(), utc_offset_minutes: 0 };
        assert_eq!(briefing_due(&bad, at(8, 0), None), None);
    }
}
