//! A project's Factory Manager and its runtime surroundings.
//!
//! * `POST /api/projects/:name/manager` finds or creates the project's manager chat session
//!   (see `tendril_core::chat::manager_brief`) and returns it. The conversation itself then runs
//!   through the ordinary chat routes.
//! * `GET /api/projects/:name/docker` lists the Docker containers that belong to the project.

use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::Arc;
use tendril_core::chat::manager_brief::{is_briefing, manager_briefing, manager_session_id};
use tendril_core::chat::ChatMessage;
use tendril_core::config::{expand_variables, load_config};
use uuid::Uuid;

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

struct ProjectInfo {
    name: String,
    repos: Vec<String>,
    context: String,
}

fn find_project(state: &AppState, name: &str) -> Result<ProjectInfo, Response> {
    let settings = load_config(&state.config_path).map_err(|e| {
        error(StatusCode::INTERNAL_SERVER_ERROR, format!("Failed to load config: {e}"))
    })?;
    let home = state.tendril_home.to_string_lossy().to_string();
    settings
        .projects
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(name))
        .map(|p| ProjectInfo {
            name: p.name.clone(),
            repos: p.repos.iter().map(|r| expand_variables(&r.path, &home)).collect(),
            context: p.context.clone(),
        })
        .ok_or_else(|| error(StatusCode::NOT_FOUND, format!("Project '{name}' not found")))
}

/// The operator's own standing orders for a project's manager, from
/// `<TENDRIL_HOME>/Projects/<Project>/manager-policy.md`, when they have written one.
fn read_policy(state: &AppState, project: &str) -> Option<String> {
    std::fs::read_to_string(
        tendril_core::config::get_project_root_dir(&state.tendril_home, project)
            .join("manager-policy.md"),
    )
    .ok()
}

/// Puts the current briefing in place of the one a manager already has, when they differ: the briefing
/// itself changed, or the operator edited `manager-policy.md`, the project's context or its repositories.
/// A manager with no session, or a session with no briefing in it, is left alone, and so is one in the
/// middle of a turn: that turn is writing the session, and it already has the briefing it started with.
pub(crate) async fn refresh_briefing(state: &AppState, project: &str) {
    let Ok(project) = find_project(state, project) else { return };
    let id = manager_session_id(&project.name);
    if state.chat_manager.is_generating(&id).await {
        return;
    }
    update_briefing(state, &project).await;
}

async fn update_briefing(state: &AppState, project: &ProjectInfo) {
    let id = manager_session_id(&project.name);
    let fresh = manager_briefing(
        &project.name,
        &project.repos,
        &project.context,
        read_policy(state, &project.name).as_deref(),
    );
    if let Ok(Some(message_id)) = state.chat_manager.inspect_session(&id, |s| {
        s.messages.iter().find(|m| m.role == "system" && is_briefing(&m.content))
            .filter(|m| m.content != fresh).map(|m| m.id.clone())
    }).await {
        let _ = state.chat_manager.replace_message_content(&id, &message_id, &fresh).await;
    }
}

pub async fn get_or_create_project_manager(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let id = manager_session_id(&project.name);
    if let Ok(summary) = state.chat_manager.inspect_session(&id, crate::routes::chat::summary_json).await {
        if !state.chat_manager.is_generating(&id).await {
            update_briefing(&state, &project).await;
        }
        return (StatusCode::OK, Json(summary)).into_response();
    }
    let title = format!("Manager · {}", project.name);
    match open_manager_session(&state, &project.name, &id, &title).await {
        Ok((session, created)) => {
            if !created && !state.chat_manager.is_generating(&id).await {
                update_briefing(&state, &project).await;
            }
            // The caller wants the id; the conversation itself is fetched by its own tail.
            (StatusCode::OK, Json(crate::routes::chat::summary_json(&session))).into_response()
        }
        Err(response) => response,
    }
}

/// `GET /api/projects/:name/manager/tabs` — the project's extra manager tabs, open and closed (see
/// `crate::manager_tabs`). The main manager is not one of them; it is always there.
pub async fn list_manager_tabs(State(state): State<Arc<AppState>>, Path(name): Path<String>) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    Json(json!({ "tabs": crate::manager_tabs::list(&state.tendril_home, &project.name) })).into_response()
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct TabRequest {
    #[serde(default)]
    pub title: Option<String>,
    /// For an existing tab: `close`, `reopen` or `rename`.
    #[serde(default)]
    pub action: Option<String>,
    /// For a new tab: open it as a plain chat, bare Claude Code with no manager briefing.
    #[serde(default)]
    pub plain: bool,
    /// For `handoff`: what to get done while the operator is away.
    #[serde(default)]
    pub goal: Option<String>,
}

fn tab_title(project: &str, tab: &crate::manager_tabs::Tab) -> String {
    format!("{} · {project} · {}", if tab.plain { "Chat" } else { "Manager" }, tab.title)
}

/// Opens a tab's conversation: a manager briefed as usual, or for a plain tab a bare one that works in the
/// project's first checkout and has no briefing at all.
async fn open_tab_session(state: &AppState, project: &ProjectInfo, tab: &crate::manager_tabs::Tab) -> Result<(), Response> {
    if !tab.plain {
        return open_manager_session(state, &project.name, &tab.session_id, &tab_title(&project.name, tab)).await.map(|_| ());
    }
    let (_, created) = state
        .chat_manager
        .get_or_create_session_with_id(&tab.session_id, &tab_title(&project.name, tab))
        .await
        .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if created {
        if let Some(r) = tendril_core::agents::project_engine::ProjectEngine::load_effective(&state.tendril_home, &project.name).role("manager") {
            let _ = state.chat_manager.set_session_agent(&tab.session_id, &r.agent, r.model.as_deref(), r.effort.as_deref()).await;
        }
    }
    if tendril_core::chat::plain::directory(&state.tendril_home, &tab.session_id).is_none() {
        let Some(dir) = project.repos.first() else {
            return Err(error(StatusCode::BAD_REQUEST, "This project has no checkout for a chat to work in"));
        };
        tendril_core::chat::plain::set(&state.tendril_home, &tab.session_id, std::path::Path::new(dir))
            .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }
    Ok(())
}

/// What a plain chat is told when the operator leaves it to carry on alone.
fn handoff_prompt(goal: &str) -> String {
    format!(
        "I'm stepping away and leaving this with you. From here you are this project's manager: your briefing is now in force, so delegate the engineering to workers and missions as it says, and keep this conversation as the place their reports come back to.\n\nWhat I want done:\n{goal}\n\nDo not wait for me or ask me to confirm routine steps. Carry on until it is done, and only stop to ask me if you are truly blocked on something only I can decide. When you finish or stop, say in a few lines what is done, what is not, and anything I should look at first."
    )
}

/// `POST /api/projects/:name/manager/tabs` — opens one more manager for the project, briefed like the
/// main one, and returns its tab.
pub async fn open_manager_tab(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    body: Option<Json<TabRequest>>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let (title, plain) = body.map(|Json(b)| (b.title, b.plain)).unwrap_or_default();
    let tab = match crate::manager_tabs::add(&state.tendril_home, &project.name, title.as_deref(), plain).await {
        Ok(tab) => tab,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    if let Err(response) = open_tab_session(&state, &project, &tab).await {
        return response;
    }
    (StatusCode::OK, Json(json!(tab))).into_response()
}

/// `POST /api/projects/:name/manager/tabs/:tab` — closes (archives), reopens or renames a tab. Closing
/// keeps the conversation, and leaves anything its manager started running: what would have woken it
/// goes to the main manager until it is reopened.
pub async fn update_manager_tab(
    State(state): State<Arc<AppState>>,
    Path((name, tab_id)): Path<(String, String)>,
    Json(body): Json<TabRequest>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let home = &state.tendril_home;
    let result = match body.action.as_deref().unwrap_or_default() {
        "close" => {
            let now = Utc::now().to_rfc3339();
            crate::manager_tabs::update(home, &project.name, &tab_id, |t| t.closed_at = Some(now)).await
        }
        "reopen" => crate::manager_tabs::update(home, &project.name, &tab_id, |t| t.closed_at = None).await,
        "rename" => {
            let Some(title) = body.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string) else {
                return error(StatusCode::BAD_REQUEST, "A tab needs a name");
            };
            crate::manager_tabs::update(home, &project.name, &tab_id, |t| t.title = title).await
        }
        "handoff" => {
            let Some(goal) = body.goal.as_deref().map(str::trim).filter(|g| !g.is_empty()).map(str::to_string) else {
                return error(StatusCode::BAD_REQUEST, "Say what you want done while you are away");
            };
            let tabs = crate::manager_tabs::list(home, &project.name);
            let Some(current) = tabs.iter().find(|t| t.id == tab_id && t.open()) else {
                return error(StatusCode::NOT_FOUND, "No such open chat");
            };
            if !current.plain {
                return error(StatusCode::BAD_REQUEST, "That tab is already a manager");
            }
            // Brief it as a manager from now on (same conversation), then give it the goal.
            tendril_core::chat::plain::clear(home, &current.session_id);
            let briefing = ChatMessage {
                id: Uuid::new_v4().to_string(),
                role: "system".to_string(),
                content: manager_briefing(&project.name, &project.repos, &project.context, read_policy(&state, &project.name).as_deref()),
                timestamp: Utc::now(),
                agent_id: None,
                model_id: None,
                raw_stream: None,
                effort: None,
            };
            if let Err(e) = state.chat_manager.add_message(&current.session_id, briefing).await {
                return error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            let session = current.session_id.clone();
            let updated = crate::manager_tabs::update(home, &project.name, &tab_id, |t| t.plain = false).await;
            if let Err(e) = state.chat_manager.start_session_turn(&session, &handoff_prompt(&goal), Default::default()).await {
                return error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
            }
            updated
        }
        other => return error(StatusCode::BAD_REQUEST, format!("'{other}' is not something a tab can do: close, reopen, rename or handoff")),
    };
    let tab = match result {
        Ok(tab) => tab,
        Err(e) => return error(StatusCode::NOT_FOUND, e),
    };
    if tab.open() {
        // Reopened (or renamed while open): its conversation is there again, briefed as of now.
        if let Err(response) = open_tab_session(&state, &project, &tab).await {
            return response;
        }
        let _ = state.chat_manager.rename_session(&tab.session_id, &tab_title(&project.name, &tab)).await;
    }
    (StatusCode::OK, Json(json!(tab))).into_response()
}

/// Opens (or creates, briefed and on the project's manager engine) a manager session for `project`
/// under `id`: the project's own manager, or a ticket conversation (`manager_brief::ticket_session_id`).
/// Returns whether it was created.
pub(crate) async fn open_manager_session(
    state: &AppState,
    project_name: &str,
    id: &str,
    title: &str,
) -> Result<(tendril_core::chat::ChatSession, bool), Response> {
    let project = find_project(state, project_name)?;
    let (session, created) = state
        .chat_manager
        .get_or_create_session_with_id(id, title)
        .await
        .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if created {
        if let Some(r) = tendril_core::agents::project_engine::ProjectEngine::load_effective(&state.tendril_home, &project.name).role("manager") {
            let _ = state.chat_manager.set_session_agent(id, &r.agent, r.model.as_deref(), r.effort.as_deref()).await;
        }
        let briefing = ChatMessage {
            id: Uuid::new_v4().to_string(),
            role: "system".to_string(),
            content: manager_briefing(
                &project.name,
                &project.repos,
                &project.context,
                read_policy(state, &project.name).as_deref(),
            ),
            timestamp: Utc::now(),
            agent_id: None,
            model_id: None,
            raw_stream: None,
            effort: None,
        };
        state
            .chat_manager
            .add_message(id, briefing)
            .await
            .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }
    Ok((session, created))
}

/// `docker ps -a`, narrowed to what belongs to the project: a compose project whose working
/// directory is inside one of its repos, or a container whose name carries the project's name.
pub async fn project_docker(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let output = tokio::process::Command::new("docker")
        .args(["ps", "-a", "--format", "{{json .}}"])
        .output()
        .await;
    let output = match output {
        Ok(o) if o.status.success() => o,
        Ok(o) => {
            let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
            // The common case on a hosted daemon: the CLI is there but the socket is not.
            let reason = if stderr.contains("docker.sock") || stderr.contains("Cannot connect") {
                "The daemon cannot reach Docker. It is probably running inside a container with no \
                 Docker socket; mount /var/run/docker.sock into it to list containers here."
                    .to_string()
            } else {
                stderr
            };
            return Json(json!({ "available": false, "reason": reason, "containers": [] })).into_response();
        }
        Err(_) => {
            return Json(json!({
                "available": false,
                "reason": "Docker is not installed or not on PATH",
                "containers": [],
            }))
            .into_response()
        }
    };

    let needle = project.name.to_ascii_lowercase();
    let containers: Vec<Value> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|c| {
            let labels = c["Labels"].as_str().unwrap_or("");
            let in_repo = project.repos.iter().any(|repo| {
                labels.contains(&format!("com.docker.compose.project.working_dir={repo}"))
            });
            in_repo
                || c["Names"]
                    .as_str()
                    .map(|n| n.to_ascii_lowercase().contains(&needle))
                    .unwrap_or(false)
        })
        .map(|c| {
            json!({
                "id": c["ID"],
                "name": c["Names"],
                "image": c["Image"],
                "state": c["State"],
                "status": c["Status"],
                "ports": c["Ports"],
            })
        })
        .collect();
    Json(json!({ "available": true, "containers": containers })).into_response()
}

/// `GET /api/projects/owners` — project name to the owner of its first repo's `origin` remote
/// (`null` when the repo is local-only or has no remote).
pub async fn project_owners(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let settings = load_config(&state.config_path).unwrap_or_default();
    let home = state.tendril_home.to_string_lossy().to_string();
    let mut owners = serde_json::Map::new();
    for project in &settings.projects {
        let owner = match project.repos.first() {
            Some(repo) => {
                let path = expand_variables(&repo.path, &home);
                tokio::process::Command::new("git")
                    .args(["-C", &path, "remote", "get-url", "origin"])
                    .output()
                    .await
                    .ok()
                    .filter(|o| o.status.success())
                    .and_then(|o| tendril_core::git::workspace::remote_owner(&String::from_utf8_lossy(&o.stdout)))
            }
            None => None,
        };
        owners.insert(project.name.clone(), json!(owner));
    }
    Json(Value::Object(owners))
}


/// `GET /api/projects/managers` — whether each project's manager is in the middle of a turn, and when
/// its conversation last moved, and how many things wait on the operator (`needsYou`). A manager that
/// has never been opened is simply not working.
pub async fn managers_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let settings = load_config(&state.config_path).unwrap_or_default();
    let dir = state.mission_driver.paths().missions_dir.clone();
    let waiting = tokio::task::spawn_blocking(move || {
        let mut counts = std::collections::HashMap::new();
        let now = Utc::now();
        for file in tendril_core::missions::store::list_missions(&dir) {
            let m = file.mission;
            if crate::attention::mission_needs_operator(m.state, m.updated, now, false) {
                let entry = counts.entry(m.project.to_ascii_lowercase()).or_insert([0usize; 2]);
                entry[0] += 1;
                entry[1] += usize::from(crate::attention::mission_needs_operator(m.state, m.updated, now, true));
            }
        }
        counts
    }).await.unwrap_or_default();
    let mut out = serde_json::Map::new();
    let generating = state.chat_manager.generating_ids().await;
    let next = crate::manager_scheduler::next_wakes(&state.tendril_home);
    let watches = crate::pr_watch::watched_projects(&state.tendril_home);
    let workers = crate::manager_tasks::active_projects(&state.tendril_home);
    for project in &settings.projects {
        let id = manager_session_id(&project.name);
        let working = generating.contains(&id);
        let other_chats = generating.iter().filter(|key| **key != id &&
            tendril_core::chat::manager_brief::base_manager_session_id(key) == id).count();
        let key = project.name.to_ascii_lowercase();
        let activity = state.chat_manager.inspect_session(&id, |s| {
            // Briefing refreshes and quiet patrols change the session without posting news.
            let reply = s.messages.iter().rev().find(|m| {
                m.role == "assistant" && !m.content.trim().is_empty()
                    && !tendril_core::chat::manager_brief::is_quiet(&m.content)
            });
            (s.updated_at.to_rfc3339(), crate::attention::ends_on_question(s, working),
                reply.map(|m| m.timestamp.to_rfc3339()))
        }).await.ok();
        let counts = waiting.get(&project.name.to_ascii_lowercase()).copied().unwrap_or_default();
        let attention = crate::attention::Attention {
            waiting_missions: counts[usize::from(activity.is_some())],
            asked: activity.as_ref().is_some_and(|(_, asked, _)| *asked),
        };
        let (updated, reply_at) = activity.map(|(updated, _, reply)| (Some(updated), reply)).unwrap_or_default();
        out.insert(
            project.name.clone(),
            json!({
                "working": working,
                "otherChats": other_chats,
                "nextWakeAt": next.get(&key),
                "watchingPr": watches.contains(&key),
                "hasWorkers": workers.contains(&key),
                "updatedAt": updated,
                "lastReplyAt": reply_at,
                // What waits on the operator: missions to approve or resume, and a question asked.
                "needsYou": attention.count(),
                "waitingMissions": attention.waiting_missions,
                "asked": attention.asked,
            }),
        );
    }
    Json(Value::Object(out))
}

/// The manager session a request came from, kept only when it is one of this project's own managers
/// other than the main one (whose news goes to it anyway).
fn asker(project: &str, session: Option<String>) -> Option<String> {
    session
        .map(|s| s.trim().to_string())
        .filter(|s| crate::manager_tabs::belongs_to(project, s) && *s != manager_session_id(project))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeRequest {
    pub after_seconds: u64,
    #[serde(default)]
    pub note: String,
    /// The manager session asking (`$TENDRIL_CHAT_SESSION_ID`), so the answer goes back to that tab.
    #[serde(default)]
    pub session: Option<String>,
}

/// `POST /api/projects/:name/manager/wake` — the manager asks to be woken later, with a note.
pub async fn schedule_manager_wake(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(body): Json<WakeRequest>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    match crate::manager_scheduler::add_wake(&state.tendril_home, &project.name, body.after_seconds, &body.note, asker(&project.name, body.session)).await {
        Ok(wake) => (StatusCode::OK, Json(json!(wake))).into_response(),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRequest {
    /// Five-field cron expression, for example `0 3 * * *`.
    pub cron: String,
    pub note: String,
    /// Minutes east of UTC for the cron's wall clock. Defaults to UTC.
    #[serde(default)]
    pub utc_offset_minutes: i32,
    #[serde(default)]
    pub session: Option<String>,
}

/// `POST /api/projects/:name/manager/schedules` — the manager asks to be prompted on a recurring schedule.
pub async fn add_manager_schedule(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(body): Json<ScheduleRequest>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    match crate::manager_scheduler::add_schedule(
        &state.tendril_home,
        &project.name,
        &body.cron,
        body.utc_offset_minutes,
        &body.note,
        asker(&project.name, body.session),
    )
    .await
    {
        Ok(schedule) => (StatusCode::OK, Json(json!(schedule))).into_response(),
        Err(message) => error(StatusCode::BAD_REQUEST, message),
    }
}

/// `GET /api/projects/:name/manager/schedules` — the project's recurring schedules.
pub async fn list_manager_schedules(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let schedules = crate::manager_scheduler::list_schedules(&state.tendril_home, &project.name).await;
    (StatusCode::OK, Json(json!({ "schedules": schedules }))).into_response()
}

/// `DELETE /api/projects/:name/manager/schedules/:id` — stop a recurring schedule.
pub async fn remove_manager_schedule(
    State(state): State<Arc<AppState>>,
    Path((name, id)): Path<(String, String)>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    match crate::manager_scheduler::remove_schedule(&state.tendril_home, &project.name, &id).await {
        Ok(true) => (StatusCode::OK, Json(json!({ "removed": true }))).into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, format!("No schedule matches '{id}'")),
        Err(message) => error(StatusCode::BAD_REQUEST, message),
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct WatchPrRequest {
    pub pr: u64,
    #[serde(default)]
    pub repo: Option<String>,
    /// The manager session asking (`$TENDRIL_CHAT_SESSION_ID`), so the answer goes back to that tab.
    #[serde(default)]
    pub session: Option<String>,
}

/// `POST /api/projects/:name/manager/watch` — the manager asks the daemon to watch a pull request's
/// checks and wake it with the result once they have all finished.
pub async fn watch_pull_request(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(body): Json<WatchPrRequest>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let watch = crate::pr_watch::add_watch(&state.tendril_home, &project.name, body.pr, body.repo, asker(&project.name, body.session)).await;
    (StatusCode::OK, Json(json!(watch))).into_response()
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRequest {
    #[serde(default)]
    pub title: String,
    pub prompt: String,
    /// An existing directory to work in, instead of a fresh worktree on a new branch.
    #[serde(default)]
    pub dir: Option<String>,
    /// The branch to cut the task's branch from, instead of the remote's main branch.
    #[serde(default)]
    pub from: Option<String>,
    /// The id of a finished task to send back with `prompt`, instead of starting a new one.
    #[serde(default, rename = "continue")]
    pub continue_id: Option<String>,
    /// The agent to run the task with, as `claude` or `codex:model:effort`. Default: the project's worker engine.
    #[serde(default)]
    pub agent: Option<String>,
    /// The manager session asking (`$TENDRIL_CHAT_SESSION_ID`), so the answer goes back to that tab.
    #[serde(default)]
    pub session: Option<String>,
}

/// `POST /api/projects/:name/manager/tasks` — the manager hands a small job straight to one agent, or
/// sends a finished one back (see `crate::manager_tasks`).
pub async fn start_manager_task(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(body): Json<TaskRequest>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let result = match body.continue_id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => crate::manager_tasks::send_back(&state, &project.name, id, &body.prompt).await,
        None => {
            let Some(repo) = project.repos.first() else {
                return error(StatusCode::BAD_REQUEST, format!("Project '{}' has no repos configured", project.name));
            };
            crate::manager_tasks::start(
                &state,
                &project.name,
                std::path::Path::new(repo),
                &body.title,
                &body.prompt,
                body.dir.as_deref(),
                body.from.as_deref(),
                body.agent.as_deref(),
                asker(&project.name, body.session),
            )
            .await
        }
    };
    match result {
        Ok(task) => (StatusCode::OK, Json(json!(task))).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e),
    }
}

/// `GET /api/projects/:name/manager/tasks` — the project's tasks, running and finished-but-not-cleaned.
pub async fn list_manager_tasks(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let (home, pname) = (state.tendril_home.clone(), project.name.clone());
    match tokio::task::spawn_blocking(move || crate::manager_tasks::progress::snapshot(&home, &pname)).await {
        Ok(mut snapshot) => {
            // A worker whose last message is a question and that is not running is waiting on the operator.
            if let Some(rows) = snapshot["tasks"].as_array_mut() {
                for row in rows.iter_mut() {
                    let Some(id) = row["sessionId"].as_str().map(str::to_string) else { continue };
                    let generating = state.chat_manager.is_generating(&id).await;
                    let asked = match state.chat_manager.get_session(&id).await {
                        Ok(session) => crate::attention::ends_on_question(&session, generating),
                        Err(_) => false,
                    };
                    row["needsInput"] = json!(asked);
                }
            }
            Json(snapshot).into_response()
        }
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "Could not read worker progress"),
    }
}

/// `POST /api/projects/:name/manager/tasks/:id/stop` — stops a running task's worker.
pub async fn stop_manager_task(
    State(state): State<Arc<AppState>>,
    Path((name, id)): Path<(String, String)>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    match crate::manager_tasks::stop(&state, &project.name, &id).await {
        Ok(task) => (StatusCode::OK, Json(json!(task))).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Debug, Default, serde::Deserialize)]
pub struct CleanTaskRequest {
    #[serde(default)]
    pub force: bool,
}

/// `POST /api/projects/:name/manager/tasks/:id/clean` — removes a finished task's worktree, and its
/// branch when the commits are safe elsewhere.
pub async fn clean_manager_task(
    State(state): State<Arc<AppState>>,
    Path((name, id)): Path<(String, String)>,
    body: Option<Json<CleanTaskRequest>>,
) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let force = body.map(|b| b.force).unwrap_or(false);
    match crate::manager_tasks::clean(&state, &project.name, &id, force).await {
        Ok(done) => (StatusCode::OK, Json(json!({ "result": done }))).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e),
    }
}

/// `owner/name` from a GitHub remote URL (`git@github.com:o/r.git`, `https://github.com/o/r`).
fn github_slug(remote: &str) -> Option<String> {
    let rest = remote.trim().split("github.com").nth(1)?.trim_start_matches([':', '/']);
    let slug = rest.trim_end_matches('/').trim_end_matches(".git");
    (slug.split('/').count() == 2 && !slug.is_empty()).then(|| slug.to_string())
}

/// `GET /api/projects/:name/activity` — what the manager did on the turns the daemon started, newest
/// first.
pub async fn manager_activity(State(state): State<Arc<AppState>>, Path(name): Path<String>) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    let mut entries = crate::manager_activity::load(&state.tendril_home, &project.name, 100);
    entries.reverse();
    Json(serde_json::json!({ "entries": entries })).into_response()
}

static MY_PRS: std::sync::LazyLock<tokio::sync::Mutex<std::collections::HashMap<String, (std::time::Instant, Value)>>> =
    std::sync::LazyLock::new(Default::default);

/// `GET /api/projects/:name/my-prs` — the open pull requests in the project's repos that the signed-in
/// `gh` user opened, or is asked to review or has reviewed, and the GitHub search that lists them.
/// Cached for a minute: the header asks often and `gh` is three calls per repo.
pub async fn my_pull_requests(State(state): State<Arc<AppState>>, Path(name): Path<String>) -> impl IntoResponse {
    let project = match find_project(&state, &name) {
        Ok(p) => p,
        Err(response) => return response,
    };
    if let Some((at, value)) = MY_PRS.lock().await.get(&project.name) {
        if at.elapsed() < std::time::Duration::from_secs(60) {
            return Json(value.clone()).into_response();
        }
    }
    let mut slugs = Vec::new();
    for repo in &project.repos {
        let out = tokio::process::Command::new("git").args(["-C", repo, "remote", "get-url", "origin"]).output().await;
        if let Some(slug) = out.ok().and_then(|o| github_slug(&String::from_utf8_lossy(&o.stdout))) {
            if !slugs.contains(&slug) {
                slugs.push(slug);
            }
        }
    }
    let mut prs: Vec<Value> = Vec::new();
    for slug in &slugs {
        for (search, why) in [("author:@me", "yours"), ("review-requested:@me", "review"), ("reviewed-by:@me", "reviewed")] {
            let out = tokio::process::Command::new("gh")
                .args(["pr", "list", "--repo", slug, "--state", "open", "--search", search, "--json", "number,title,url,isDraft", "--limit", "50"])
                .output()
                .await;
            let Ok(out) = out else { continue };
            let list: Vec<Value> = serde_json::from_slice(&out.stdout).unwrap_or_default();
            for mut pr in list {
                if prs.iter().any(|p| p["url"] == pr["url"]) {
                    continue;
                }
                pr["repo"] = json!(slug);
                pr["why"] = json!(why);
                prs.push(pr);
            }
        }
    }
    let query = format!(
        "is:open is:pr archived:false (author:@me OR review-requested:@me OR reviewed-by:@me) {}",
        slugs.iter().map(|s| format!("repo:{s}")).collect::<Vec<_>>().join(" ")
    );
    let encoded: String = query
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            b' ' => "+".to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect();
    let value = json!({
        "count": prs.len(),
        "url": if slugs.is_empty() { Value::Null } else { json!(format!("https://github.com/pulls?q={encoded}")) },
        "pullRequests": prs,
    });
    MY_PRS.lock().await.insert(project.name.clone(), (std::time::Instant::now(), value.clone()));
    Json(value).into_response()
}

/// Only query GitHub on the health panel, independently of manager opening.
pub async fn deployment_health(State(state): State<Arc<AppState>>, Path(name): Path<String>) -> Response {
    let project = match find_project(&state, &name) { Ok(p) => p, Err(e) => return e };
    let mut rows = vec![];
    for repo in project.repos {
        let Ok(remote) = tokio::process::Command::new("git").args(["-C",&repo,"remote","get-url","origin"]).output().await else {continue};
        let Some(slug) = github_slug(&String::from_utf8_lossy(&remote.stdout)) else {continue};
        if !slug.split('/').all(|part| !part.is_empty() && part!=".." && part!="." && part.chars().all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))) {continue}
        let query = async {
            let fetch = |endpoint:String| async move {
                let result = tokio::process::Command::new("gh").args(["api",&endpoint]).kill_on_drop(true).output().await.ok()?;
                if !result.status.success() {return None}
                serde_json::from_slice::<Value>(&result.stdout).ok()
            };
            let deploy=fetch(format!("repos/{slug}/deployments?per_page=1")).await?;
            let id=deploy[0]["id"].as_u64()?;
            let status=fetch(format!("repos/{slug}/deployments/{id}/statuses?per_page=1")).await?;
            Some(json!({"repo":slug,"environment":deploy[0]["environment"],"state":status[0]["state"],"at":status[0]["created_at"]}))
        };
        rows.push(tokio::time::timeout(std::time::Duration::from_secs(5),query).await.ok().flatten().unwrap_or_else(||json!({"repo":slug,"state":"unknown"})));
    }
    Json(json!(rows)).into_response()
}
