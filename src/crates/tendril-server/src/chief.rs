//! Persistent portfolio queue. Only an explicit operator submission can create work.
use crate::state::AppState;
use axum::{extract::State, http::StatusCode, Json};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tendril_core::{
    chat::manager_brief::manager_session_id, config::load_config, missions::store::list_missions,
};
use tokio::sync::Mutex;

#[path = "chief_chat.rs"]
mod chat;

static LOCK: Mutex<()> = Mutex::const_new(());
#[derive(Default, Serialize, Deserialize)]
struct Board {
    #[serde(default)]
    limits: BTreeMap<String, f64>,
    #[serde(default)]
    orders: Vec<Order>,
    #[serde(default)]
    schedule: Option<crate::push::BriefingConfig>,
    #[serde(default)]
    briefing: Option<Briefing>,
}
#[derive(Serialize, Deserialize)]
struct Briefing {
    date: String,
    lines: Vec<String>,
}
#[derive(Serialize, Deserialize)]
struct Order {
    id: String,
    project: String,
    instruction: String,
    state: String,
    at: String,
    note: String,
}
fn file(home: &Path) -> PathBuf {
    home.join("chief.json")
}
fn load(home: &Path) -> Result<Board, String> {
    match std::fs::read(file(home)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Board::default()),
        Err(e) => Err(e.to_string()),
    }
}
fn save(home: &Path, board: &Board) -> Result<(), String> {
    tendril_core::fs_lock::write_atomic(
        &file(home),
        &serde_json::to_vec(board).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Action {
    Conversation,
    Consult {
        project: Option<String>,
        #[serde(default)]
        query: String,
        memory: Option<String>,
    },
    Schedule {
        time: String,
        offset: i32,
    },
    Dispatch {
        projects: Vec<String>,
        instruction: String,
    },
    Limit {
        project: String,
        amount: f64,
    },
    Cancel {
        id: String,
    },
}
type Response = Result<Json<Value>, (StatusCode, Json<Value>)>;
fn bad(message: impl ToString) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"error":message.to_string()})),
    )
}
pub async fn read(State(state): State<Arc<AppState>>) -> Response {
    let board = load(&state.tendril_home).map_err(bad)?;
    Ok(Json(json!(board)))
}
pub async fn change(State(state): State<Arc<AppState>>, Json(action): Json<Action>) -> Response {
    if let Action::Consult { project, query, memory } = action {
        return chat::consult(&state, project, query, memory).await;
    }
    let _guard = LOCK.lock().await;
    let mut board = load(&state.tendril_home).map_err(bad)?;
    let settings = load_config(&state.config_path).map_err(bad)?;
    let valid = |name: &str| {
        settings.projects.iter().any(|p| p.name == name)
            && settings
                .projects
                .iter()
                .filter(|p| manager_session_id(&p.name) == manager_session_id(name))
                .count()
                == 1
    };
    match action {
        Action::Conversation => return chat::conversation(&state).await,
        Action::Consult { .. } => unreachable!(),
        Action::Schedule { time, offset } => {
            if time.is_empty() {
                board.schedule = None;
            } else {
                if chrono::NaiveTime::parse_from_str(&time, "%H:%M").is_err()
                    || !(-840..=840).contains(&offset)
                {
                    return Err(bad("Invalid briefing time"));
                }
                board.schedule = Some(crate::push::BriefingConfig {
                    time,
                    utc_offset_minutes: offset,
                });
            }
        }
        Action::Limit { project, amount } => {
            if !valid(&project) || !amount.is_finite() || amount < 0.0 {
                return Err(bad("Invalid project or limit"));
            }
            if amount == 0.0 {
                board.limits.remove(&project);
            } else {
                board.limits.insert(project, amount);
            }
        }
        Action::Cancel { id } => {
            let order = board
                .orders
                .iter_mut()
                .find(|o| o.id == id && o.state == "queued")
                .ok_or_else(|| bad("This order is no longer queued"))?;
            order.state = "cancelled".into();
            order.note.clear();
        }
        Action::Dispatch {
            projects,
            instruction,
        } => {
            let instruction = instruction.trim();
            if projects.is_empty()
                || projects.len() > 100
                || instruction.is_empty()
                || instruction.len() > 8000
            {
                return Err(bad("Choose 1–100 projects and enter a shorter instruction"));
            }
            let mut ids = HashSet::new();
            for project in projects {
                if !valid(&project)
                    || !ids.insert(manager_session_id(&project))
                    || board.orders.iter().any(|o| {
                        o.project == project
                            && matches!(o.state.as_str(), "queued" | "running" | "starting")
                    })
                {
                    return Err(bad(format!(
                        "Unknown, duplicate or already assigned project: {project}"
                    )));
                }
                board.orders.push(Order {
                    id: uuid::Uuid::new_v4().to_string(),
                    project,
                    instruction: instruction.to_string(),
                    state: "queued".into(),
                    at: Utc::now().to_rfc3339(),
                    note: String::new(),
                });
            }
            let mut history = 0;
            board.orders.reverse();
            board.orders.retain(|o| {
                matches!(o.state.as_str(), "queued" | "running" | "starting") || {
                    history += 1;
                    history <= 100
                }
            });
            board.orders.reverse();
        }
    }
    save(&state.tendril_home, &board).map_err(bad)?;
    Ok(Json(json!(board)))
}

pub fn spawn(state: Arc<AppState>) {
    tokio::spawn(async move {
        loop {
            if let Err(error) = tick(&state).await {
                tracing::warn!("Chief of Staff: {error}");
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
}
async fn tick(state: &Arc<AppState>) -> Result<(), String> {
    let _guard = LOCK.lock().await;
    let home = &state.tendril_home;
    let mut board = load(home)?;
    if let Some(date) = board.schedule.as_ref().and_then(|cfg| {
        crate::manager_scheduler::briefing_due(
            cfg,
            Utc::now(),
            board.briefing.as_ref().map(|b| b.date.as_str()),
        )
    }) {
        let jobs = state
            .job_manager
            .list_jobs(None, 2000)
            .await
            .map_err(|e| e.to_string())?;
        let since = Utc::now() - chrono::Duration::hours(24);
        let mut lines = vec![];
        let settings = load_config(&state.config_path).map_err(|e| e.to_string())?;
        let missions = list_missions(&state.mission_driver.paths().missions_dir);
        for p in settings.projects {
            let recent: Vec<_> = jobs
                .iter()
                .filter(|j| j.project == p.name && j.completed_at.is_some_and(|t| t >= since))
                .collect();
            let failed = recent
                .iter()
                .filter(|j| {
                    matches!(
                        j.status,
                        tendril_core::models::JobStatus::Failed
                            | tendril_core::models::JobStatus::Timeout
                    )
                })
                .count();
            let cost: f64 = recent.iter().filter_map(|j| j.cost).sum();
            let waiting = missions
                .iter()
                .filter(|m| {
                    m.mission.project == p.name
                        && matches!(
                            m.mission.state,
                            tendril_core::missions::model::MissionState::Paused
                                | tendril_core::missions::model::MissionState::AwaitingApproval
                                | tendril_core::missions::model::MissionState::Review
                        )
                })
                .count();
            if !recent.is_empty() || waiting > 0 {
                lines.push(format!("{} · {} jobs ended · {} failed or timed out · {} waiting · ${cost:.2} recorded",p.name,recent.len(),failed,waiting));
            }
        }
        board.briefing = Some(Briefing { date, lines });
        save(home, &board)?;
    }
    if !board
        .orders
        .iter()
        .any(|o| matches!(o.state.as_str(), "queued" | "running" | "starting"))
    {
        return Ok(());
    }
    let settings = load_config(&state.config_path).map_err(|e| e.to_string())?;
    let missions = list_missions(&state.mission_driver.paths().missions_dir);
    let tasks = crate::manager_tasks::active_projects(home);
    let mut busy_jobs = HashSet::new();
    for status in [
        tendril_core::models::JobStatus::Running,
        tendril_core::models::JobStatus::Queued,
    ] {
        for job in state
            .job_manager
            .list_jobs(Some(status), 2000)
            .await
            .map_err(|e| e.to_string())?
        {
            busy_jobs.insert(job.project.to_ascii_lowercase());
        }
    }
    let mut occupied = HashSet::new();
    let mut active = HashSet::new();
    let mut roots = BTreeMap::new();
    for p in &settings.projects {
        let paths: Vec<_> = p
            .repos
            .iter()
            .filter(|r| !r.path.is_empty())
            .map(|r| {
                let path = PathBuf::from(tendril_core::config::expand_variables(
                    &r.path,
                    &home.to_string_lossy(),
                ));
                path.canonicalize().unwrap_or(path)
            })
            .collect();
        if state
            .chat_manager
            .is_generating(&manager_session_id(&p.name))
            .await
            || tasks.contains(&p.name.to_ascii_lowercase())
            || busy_jobs.contains(&p.name.to_ascii_lowercase())
            || missions.iter().any(|f| {
                f.mission.project.eq_ignore_ascii_case(&p.name) && f.mission.current_job.is_some()
            })
        {
            active.insert(p.name.clone());
            occupied.extend(paths.iter().cloned());
        }
        roots.insert(p.name.clone(), paths);
    }
    let mut changed = false;
    for o in &mut board.orders {
        if !matches!(o.state.as_str(), "running" | "starting") || active.contains(&o.project) {
            continue;
        }
        let id = manager_session_id(&o.project);
        let marker = format!("[Chief {}]", o.id);
        let report = state
            .chat_manager
            .inspect_session(&id, |s| {
                let start = s
                    .messages
                    .iter()
                    .rposition(|m| m.role == "system" && m.content.starts_with(&marker))?;
                s.messages[start + 1..]
                    .iter()
                    .take_while(|m| m.role != "user" && m.role != "system")
                    .find(|m| m.role == "assistant" && !m.content.trim().is_empty())
                    .map(|m| m.content.chars().take(800).collect::<String>())
            })
            .await
            .ok()
            .flatten();
        o.state = if report.is_some() {
            "reported"
        } else {
            "review"
        }
        .into();
        o.note = report.unwrap_or_else(|| {
            "No confirmed report. Inspect the conversation before retrying.".into()
        });
        changed = true;
    }
    // Reserve at most two concurrent dispatches. A project sharing a checkout waits its turn.
    let mut chosen = None;
    if board
        .orders
        .iter()
        .filter(|o| matches!(o.state.as_str(), "running" | "starting"))
        .count()
        < 2
    {
        for (i, o) in board
            .orders
            .iter_mut()
            .enumerate()
            .filter(|(_, o)| o.state == "queued")
        {
            let spent: f64 = missions
                .iter()
                .filter(|f| f.mission.project.eq_ignore_ascii_case(&o.project))
                .map(|f| f.mission.cost)
                .sum();
            let reason = if !roots.contains_key(&o.project) {
                "Project unavailable"
            } else if board.limits.get(&o.project).is_some_and(|v| spent >= *v) {
                "Mission budget reached"
            } else if active.contains(&o.project) {
                "Waiting for current work"
            } else if roots[&o.project].iter().any(|r| {
                occupied
                    .iter()
                    .any(|busy| r.starts_with(busy) || busy.starts_with(r))
            }) {
                "Waiting for shared repository"
            } else {
                chosen = Some(i);
                break;
            };
            if o.note != reason {
                o.note = reason.into();
                changed = true
            }
        }
    }
    let Some(i) = chosen else {
        return if changed { save(home, &board) } else { Ok(()) };
    };
    let o = &mut board.orders[i];
    let id = manager_session_id(&o.project);
    let prompt=format!("[Chief {}] Portfolio assignment for {} only. Inspect existing work first and do not duplicate it. Respect approvals, budget and project policy. Coordinate workers in isolated branches. Report evidence, outstanding risks and any decision needed. Never publish or deploy without operator authorization.\n{}",o.id,o.project,o.instruction);
    let project = o.project.clone();
    o.state = "starting".into();
    o.note.clear();
    // Record the claim before delivery. An interrupted claim needs review, never blind replay.
    save(home, &board)?;
    let result = match crate::routes::projects::open_manager_session(
        state,
        &project,
        &id,
        &format!("Manager · {project}"),
    )
    .await
    {
        Ok(_) => {
            crate::routes::projects::refresh_briefing(state, &project).await;
            state
                .chat_manager
                .start_session_turn(
                    &id,
                    &prompt,
                    tendril_core::chat::execution::ChatTurnOptions {
                        role: Some("system".into()),
                        ..Default::default()
                    },
                )
                .await
                .map_err(|e| e.to_string())
        }
        Err(_) => Err("Could not open the manager".into()),
    };
    let o = &mut board.orders[i];
    match result {
        Ok(()) => o.state = "running".into(),
        Err(e) => {
            o.state = "review".into();
            o.note = e;
        }
    }
    save(home, &board)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn queue_survives_restart_and_rejects_duplicates_without_partial_writes() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new(dir.path().to_owned(), "test".into()));
        std::fs::write(
            &state.config_path,
            "projects:\n  - name: Shop\n  - name: Web\n",
        )
        .unwrap();
        let send = |names: Vec<&str>| {
            change(
                State(state.clone()),
                Json(Action::Dispatch {
                    projects: names.into_iter().map(str::to_string).collect(),
                    instruction: "Review logs".into(),
                }),
            )
        };
        let _ = send(vec!["Shop"]).await.unwrap();
        assert!(send(vec!["Web", "Shop"]).await.is_err());
        let board = load(dir.path()).unwrap();
        assert_eq!(board.orders.len(), 1);
        let _ = change(
            State(state.clone()),
            Json(Action::Cancel {
                id: board.orders[0].id.clone(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(load(dir.path()).unwrap().orders[0].state, "cancelled");
        let _ = send(vec!["Web"]).await.unwrap();
        let mut board = load(dir.path()).unwrap();
        board.orders[1].state = "starting".into();
        save(dir.path(), &board).unwrap();
        tick(&state).await.unwrap();
        assert_eq!(load(dir.path()).unwrap().orders[1].state, "review");
    }
}
