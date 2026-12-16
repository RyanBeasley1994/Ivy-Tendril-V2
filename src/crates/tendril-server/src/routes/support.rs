//! `/api/support`: the Support page's view of Propriotec Operations' tickets
//! (`tendril_core::support`). The daemon holds the Operations login; the webview only ever sees
//! tickets and [`tendril_core::support::SupportStatus`].

use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use tendril_core::chat::manager_brief::ticket_session_id;
use tendril_core::chat::execution::ChatTurnOptions;
use tendril_core::chat::models::ChatQueuedItem;
use tendril_core::config::load_config;
use tendril_core::error::TendrilError;
use tendril_core::support;
use tendril_core::support_cases;

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn failed(e: TendrilError) -> Response {
    let status = match e {
        TendrilError::Validation(_) => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    error(status, e.to_string())
}

fn answer(result: Result<serde_json::Value, TendrilError>) -> Response {
    match result {
        Ok(v) => Json(v).into_response(),
        Err(e) => failed(e),
    }
}

pub async fn get_status(State(state): State<Arc<AppState>>) -> Response {
    Json(support::status(&state.tendril_home)).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    #[serde(default)]
    pub base_url: String,
    pub email: String,
    pub password: String,
}

pub async fn connect(State(state): State<Arc<AppState>>, Json(req): Json<ConnectRequest>) -> Response {
    match support::connect(&state.tendril_home, &req.base_url, &req.email, &req.password).await {
        Ok(status) => Json(status).into_response(),
        Err(e) => failed(e),
    }
}

pub async fn disconnect(State(state): State<Arc<AppState>>) -> Response {
    match support::disconnect(&state.tendril_home) {
        Ok(()) => Json(support::status(&state.tendril_home)).into_response(),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    #[serde(default)]
    pub include_done: bool,
}

pub async fn list_tickets(State(state): State<Arc<AppState>>, Query(q): Query<ListQuery>) -> Response {
    answer(support::list_tickets(&state.tendril_home, q.include_done).await)
}

/// The sidebar badge. An unconnected daemon answers zero rather than an error, so the badge is
/// simply absent until Support is set up.
pub async fn count(State(state): State<Arc<AppState>>) -> Response {
    if !support::status(&state.tendril_home).configured {
        return Json(json!({ "count": 0, "configured": false })).into_response();
    }
    match support::unread_count(&state.tendril_home).await {
        Ok(count) => Json(json!({ "count": count, "configured": true })).into_response(),
        Err(e) => failed(e),
    }
}

pub async fn get_ticket(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    answer(support::get_ticket(&state.tendril_home, &id).await)
}

/// `GET /api/support/tickets/:id/attachments/:message/:index` — one attachment, fetched (once) by the
/// daemon with the operator's Operations session, as base64 in JSON: the app cannot sign in to
/// Operations itself, and every support call already goes through the same JSON bridge.
pub async fn get_attachment(
    State(state): State<Arc<AppState>>,
    Path((id, message, index)): Path<(String, String, usize)>,
) -> Response {
    use base64::Engine;
    let home = &state.tendril_home;
    let ticket = match support::get_ticket(home, &id).await {
        Ok(t) => t,
        Err(e) => return failed(e),
    };
    match tendril_core::support_attachments::read(home, &ticket, &message, index).await {
        Ok((a, bytes)) => Json(json!({
            "filename": a.filename,
            "contentType": a.content_type,
            "image": a.image,
            "size": bytes.len(),
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
        }))
        .into_response(),
        Err(e) => failed(e),
    }
}

pub async fn mark_read(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    answer(support::mark_read(&state.tendril_home, &id).await.map(|()| json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyRequest {
    pub content: String,
    #[serde(default)]
    pub internal: bool,
}

#[derive(Deserialize)]
pub struct EditMessage {
    content: String,
}

pub async fn edit_message(
    State(state): State<Arc<AppState>>,
    Path((id, message)): Path<(String, String)>,
    Json(req): Json<EditMessage>,
) -> Response {
    answer(support::change_message(&state.tendril_home, &id, &message, Some(&req.content)).await)
}

pub async fn delete_message(
    State(state): State<Arc<AppState>>,
    Path((id, message)): Path<(String, String)>,
) -> Response {
    answer(support::change_message(&state.tendril_home, &id, &message, None).await)
}

pub async fn reply(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(req): Json<ReplyRequest>) -> Response {
    answer(support::reply(&state.tendril_home, &id, &req.content, req.internal).await)
}

#[derive(Debug, Deserialize)]
pub struct StatusRequest {
    pub status: String,
}

pub async fn set_status(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(req): Json<StatusRequest>) -> Response {
    answer(support::set_status(&state.tendril_home, &id, &req.status).await)
}

#[derive(Debug, Deserialize)]
pub struct TypeRequest {
    #[serde(rename = "type")]
    pub ticket_type: String,
}

pub async fn set_type(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(req): Json<TypeRequest>) -> Response {
    answer(support::set_type(&state.tendril_home, &id, &req.ticket_type).await)
}

#[derive(Debug, Default, Deserialize)]
pub struct CloseRequest {
    #[serde(default)]
    pub message: Option<String>,
}

pub async fn close(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(req): Json<CloseRequest>) -> Response {
    answer(support::close(&state.tendril_home, &id, req.message.as_deref()).await.map(|()| json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRequest {
    pub project: String,
    #[serde(default)]
    pub instructions: String,
    pub global_scope: Option<support::GlobalScope>,
    pub existing_session: Option<String>,
}

fn check_global_handoff(ticket: &serde_json::Value, id: &str, project: &str, req: &HandoffRequest) -> Result<(), &'static str> {
    if !matches!(ticket["status"].as_str(), Some("OPEN" | "PENDING" | "IN_PROGRESS" | "AWAITING_REPLY"))
        || ticket["id"].as_str() != Some(id) || req.instructions.len() > 8000 {
        return Err("Check ticket, status and instruction length");
    }
    let existing = &ticket["handoff"];
    let expected = ticket_session_id(project, id);
    match req.existing_session.as_deref() {
        None if existing.is_null() => Ok(()),
        Some(session) if session == expected && existing["project"] == project
            && existing["sessionId"] == session && existing["doneAt"].is_null() => Ok(()),
        _ => Err("Check the ticket's existing handoff before proceeding"),
    }
}

/// Hands a ticket to a project: a fresh manager conversation about it, briefed like the project's
/// manager and opened with the whole ticket and the operator's first steer. The operator guides it
/// from the ticket panel. Handing the same ticket over again reopens that conversation and, when the
/// operator wrote something, sends it there. The partner sees none of it.
pub async fn handoff(State(state): State<Arc<AppState>>, Path(id): Path<String>, Json(req): Json<HandoffRequest>) -> Response {
    let home = &state.tendril_home;
    let Some(project) = find_project(&state, &req.project) else {
        return error(StatusCode::NOT_FOUND, format!("Project '{}' not found", req.project));
    };
    // Serialize Global requests from concurrent clients through check and record.
    static GLOBAL_HANDOFF: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = if req.global_scope.is_some() { Some(GLOBAL_HANDOFF.lock().await) } else { None };
    let ticket = match support::get_ticket(home, &id).await {
        Ok(t) => t,
        Err(e) => return failed(e),
    };
    let (first, steer) = if let Some(scope) = req.global_scope {
        if let Err(message) = check_global_handoff(&ticket, &id, &project, &req) {
            return error(StatusCode::CONFLICT, message);
        }
        let (first, follow_up) = support::global_handoff(&ticket, &project, scope, &req.instructions);
        (first, Some(follow_up))
    } else {
        (support::handoff_prompt(&ticket, &project, &req.instructions),
         Some(req.instructions.trim().to_string()).filter(|i| !i.is_empty()))
    };
    match start_ticket_conversation(&state, &project, &id, &ticket, first, steer).await {
        Ok(handoff) => Json(handoff).into_response(),
        Err(response) => response,
    }
}

pub(crate) fn find_project(state: &AppState, name: &str) -> Option<String> {
    load_config(&state.config_path)
        .ok()
        .and_then(|s| s.projects.into_iter().find(|p| p.name.eq_ignore_ascii_case(name.trim())))
        .map(|p| p.name)
}

/// Opens (or reopens) the ticket's manager conversation on `project`: `first` starts a new one,
/// `steer` is sent to one that already exists. Records the hand-off and moves a waiting ticket to
/// In Progress.
pub(crate) async fn start_ticket_conversation(
    state: &Arc<AppState>,
    project: &str,
    id: &str,
    ticket: &serde_json::Value,
    first: String,
    steer: Option<String>,
) -> Result<support::Handoff, Response> {
    let home = &state.tendril_home;
    let session_id = ticket_session_id(project, id);
    let title = format!("Ticket · {}", ticket["subject"].as_str().unwrap_or(id));
    let (_, created) = crate::routes::projects::open_manager_session(state, project, &session_id, &title).await?;
    let prompt = if created { Some(first) } else { steer };
    if let Some(prompt) = prompt {
        send_to_session(state, &session_id, prompt)
            .await
            .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    }
    let handoff = support::record_handoff(home, id, project, &session_id)
        .map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if ticket["status"].as_str().is_some_and(|s| s == "OPEN" || s == "PENDING") {
        if let Err(e) = support::set_status(home, id, "IN_PROGRESS").await {
            tracing::warn!("support handoff status on {id} failed: {e}");
        }
    }
    Ok(handoff)
}

/// Sends `prompt` to a manager conversation, queued behind a turn already running.
pub(crate) async fn send_to_session(state: &Arc<AppState>, session_id: &str, prompt: String) -> Result<(), String> {
    if state.chat_manager.is_generating(session_id).await {
        let item = ChatQueuedItem {
            id: uuid::Uuid::new_v4().to_string(),
            prompt,
            attachments: None,
            created_at: chrono::Utc::now(),
            role: None,
        };
        state.chat_manager.enqueue_message(session_id, item).await;
        Ok(())
    } else {
        state
            .chat_manager
            .start_session_turn(session_id, &prompt, ChatTurnOptions::default())
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

/* ------------------------------------------------------------------ triage */

pub async fn get_settings(State(state): State<Arc<AppState>>) -> Response {
    let mut view = support_cases::view(&support_cases::load_settings(&state.tendril_home));
    view.approvals = support_cases::approval_stats(&state.tendril_home);
    Json(view).into_response()
}

pub async fn put_settings(State(state): State<Arc<AppState>>, Json(req): Json<support_cases::SettingsInput>) -> Response {
    if let Some(p) = req.manager_project.as_deref().filter(|p| !p.trim().is_empty()) {
        if find_project(&state, p).is_none() {
            return error(StatusCode::NOT_FOUND, format!("Project '{p}' not found"));
        }
    }
    match support_cases::save_settings(&state.tendril_home, req) {
        Ok(mut v) => {
            v.approvals = support_cases::approval_stats(&state.tendril_home);
            Json(v).into_response()
        }
        Err(e) => failed(e),
    }
}

pub async fn get_case(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let case = support_cases::load_case(&state.tendril_home, &id);
    let mut value = serde_json::to_value(&case).unwrap_or_default();
    value["working"] = serde_json::json!(case.working());
    Json(value).into_response()
}

#[derive(Debug, Default, Deserialize)]
pub struct ApproveRequest {
    #[serde(default)]
    pub content: Option<String>,
}

/// The operator approves a held reply, with their edit if they made one, and it goes to the partner.
pub async fn approve_draft(
    State(state): State<Arc<AppState>>,
    Path((id, draft)): Path<(String, String)>,
    Json(req): Json<ApproveRequest>,
) -> Response {
    answer(
        support::send_draft(&state.tendril_home, &id, &draft, req.content.as_deref())
            .await
            .map(|d| json!(d)),
    )
}

/// `POST /api/support/tickets/:id/dry-run` — works a ticket the way triage would, in its own
/// conversation, with nothing reaching the ticket: replies are held and can't be sent, notes are kept on
/// the run, and the ticket's status and type are left alone. For trying triage on a past ticket.
pub async fn start_dry_run(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let home = &state.tendril_home;
    let settings = support_cases::load_settings(home);
    let Some(project) = settings.manager_project.as_deref().and_then(|p| find_project(&state, p)) else {
        return error(StatusCode::BAD_REQUEST, "Choose the support manager's project in Triage settings first");
    };
    let ticket = match support::get_ticket(home, &id).await {
        Ok(t) => t,
        Err(e) => return error(StatusCode::BAD_GATEWAY, e.to_string()),
    };
    let run = &uuid::Uuid::new_v4().to_string()[..8];
    let session_id = ticket_session_id(&project, &format!("dry-{id}-{run}"));
    let subject = ticket["subject"].as_str().unwrap_or(&id).to_string();
    if let Err(e) = support_cases::start_dry_run(home, &id, &subject, &session_id) {
        return error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let title = format!("Dry run · {subject}");
    if let Err(response) = crate::routes::projects::open_manager_session(&state, &project, &session_id, &title).await {
        let _ = support_cases::end_dry_run(home, &id);
        return response;
    }
    let prompt = format!(
        "DRY RUN. This is a practice run on a real ticket: work it exactly as you would for real. Nothing you do reaches the ticket or the partner (replies are held, notes are kept on the run), so don't hold back on that account.\n\n{}",
        support::triage_prompt(home, &ticket, &project)
    );
    if let Err(e) = send_to_session(&state, &session_id, prompt).await {
        let _ = support_cases::end_dry_run(home, &id);
        return error(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    Json(json!({ "sessionId": session_id })).into_response()
}

/// `DELETE /api/support/tickets/:id/dry-run` — ends the run and throws its case away.
pub async fn end_dry_run(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    answer(support_cases::end_dry_run(&state.tendril_home, &id).map(|()| json!({ "ok": true })))
}

pub async fn discard_draft(State(state): State<Arc<AppState>>, Path((id, draft)): Path<(String, String)>) -> Response {
    answer(support::discard_draft(&state.tendril_home, &id, &draft).map(|d| json!(d)))
}

#[cfg(test)]
mod global_handoff_tests {
    use super::*;

    #[test]
    fn global_handoff_requires_an_open_ticket_and_reuses_only_the_correct_session() {
        let mut req: HandoffRequest = serde_json::from_value(json!({
            "project":"Web", "globalScope":"fix_and_reply"
        })).unwrap();
        let mut t = json!({"id":"42","status":"OPEN"});
        assert!(check_global_handoff(&t, "42", "Web", &req).is_ok());
        let session = ticket_session_id("Web", "42");
        t["handoff"] = json!({"project":"Web","sessionId":session});
        assert!(check_global_handoff(&t, "42", "Web", &req).is_err());
        req.existing_session = Some(session);
        assert!(check_global_handoff(&t, "42", "Web", &req).is_ok());
        assert!(check_global_handoff(&t, "42", "Shop", &req).is_err());
        t["status"] = json!("CLOSED");
        assert!(check_global_handoff(&t, "42", "Web", &req).is_err());
    }

    #[test]
    fn global_handoff_keeps_fix_and_reply_permissions_separate() {
        use support::GlobalScope::*;
        let t = json!({"id":"42","messages":[{"content":"partner text"}]});
        for (scope, fix, reply) in [(Investigate,false,false),(Reply,false,true),(Fix,true,false),(FixAndReply,true,true)] {
            let (first, follow) = support::global_handoff(&t,"Web",scope,"check sign in");
            assert!(first.contains("partner text") && first.ends_with(&follow));
            assert_eq!(follow.contains("delegate a scoped fix"),fix);
            assert_eq!(follow.contains("tendril support reply"),reply);
            assert!(!first.contains("--operator-asked"));
        }
    }
}
