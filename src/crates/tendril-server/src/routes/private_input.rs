//! Process-local secrets. Only labels cross back to the client.
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};
use tendril_core::chat::manager_brief::is_manager_session;
use tokio::sync::Mutex;

pub(crate) type Inputs = Arc<Mutex<HashMap<String, BTreeMap<String, String>>>>;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    List,
    Workers,
    Remove {
        name: String,
    },
    Save {
        name: String,
        value: String,
    },
    Use {
        name: String,
        instruction: String,
        worker: Option<String>,
    },
    Once {
        value: String,
        instruction: String,
        worker: Option<String>,
    },
}

pub async fn handle(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(request): Json<Request>,
) -> Result<Json<Vec<String>>, StatusCode> {
    if !is_manager_session(&id)
        || state
            .chat_manager
            .inspect_session(&id, |s| s.id == id)
            .await
            .ok()
            != Some(true)
    {
        return Err(StatusCode::NOT_FOUND);
    }
    let mut inputs = state.manager_inputs.lock().await;
    let launch = match request {
        Request::Workers => {
            drop(inputs);
            let home = state.tendril_home.clone();
            return tokio::task::spawn_blocking(move || {
                Json(
                    crate::manager_tasks::private_workers(&home, &id)
                        .iter()
                        .map(|t| format!("{} · {}", t.id, t.title))
                        .collect(),
                )
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
        }
        Request::List => None,
        Request::Save { name, value } => {
            if name.is_empty()
                || name.len() > 48
                || name.trim() != name
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b" ._-".contains(&b))
                || value.trim().is_empty()
                || value.contains('\0')
                || value.len() > 16384
                || name.contains(&value)
            {
                return Err(StatusCode::BAD_REQUEST);
            }
            let entries = inputs.entry(id.clone()).or_default();
            if entries.len() >= 20 || entries.contains_key(&name) {
                return Err(StatusCode::CONFLICT);
            }
            entries.insert(name, value);
            None
        }
        Request::Remove { name } => {
            if let Some(entries) = inputs.get_mut(&id) {
                entries.remove(&name);
                if entries.is_empty() {
                    inputs.remove(&id);
                }
            }
            None
        }
        Request::Use {
            name,
            instruction,
            worker,
        } => {
            let value = inputs
                .get(&id)
                .and_then(|e| e.get(&name))
                .ok_or(StatusCode::NOT_FOUND)?;
            Some((instruction, value.clone(), worker))
        }
        Request::Once {
            value,
            instruction,
            worker,
        } => Some((instruction, value, worker)),
    };
    let labels = inputs
        .get(&id)
        .map(|e| e.keys().cloned().collect())
        .unwrap_or_default();
    drop(inputs);
    if let Some((instruction, value, worker)) = launch {
        if let Some(worker) = worker {
            let task = crate::manager_tasks::private_workers(&state.tendril_home, &id)
                .into_iter()
                .find(|t| t.id == worker)
                .ok_or(StatusCode::CONFLICT)?;
            crate::manager_tasks::resume_task(
                &state,
                &task.project,
                &worker,
                &instruction,
                Some((&id, value)),
            )
            .await
            .map_err(|_| StatusCode::CONFLICT)?;
            return Ok(Json(labels));
        }
        if state.chat_manager.is_generating(&id).await {
            return Err(StatusCode::CONFLICT);
        }
        state
            .chat_manager
            .start_private_manager_turn(&id, &instruction, value)
            .await
            .map_err(|_| StatusCode::BAD_REQUEST)?;
    }
    Ok(Json(labels))
}
