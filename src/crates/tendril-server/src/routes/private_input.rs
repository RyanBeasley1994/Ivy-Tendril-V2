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
use tendril_core::chat::manager_brief::{base_manager_session_id, is_manager_session};
use tendril_core::secrets::SecretError;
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

fn status_of(e: SecretError) -> StatusCode {
    match e {
        SecretError::BadName | SecretError::BadValue => StatusCode::BAD_REQUEST,
        SecretError::Exists | SecretError::TooMany => StatusCode::CONFLICT,
        SecretError::Missing => StatusCode::NOT_FOUND,
        SecretError::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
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
    // Saved secrets live in the encrypted store, so they survive a daemon restart. The lock only keeps
    // two requests from writing the store at once.
    let inputs = state.manager_inputs.lock().await;
    let store = tendril_core::secrets::SecretStore::open(&state.tendril_home);
    let scope = base_manager_session_id(&id);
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
            store.set(scope, &name, &value).map_err(status_of)?;
            None
        }
        Request::Remove { name } => {
            store.remove(scope, &name).map_err(status_of)?;
            None
        }
        Request::Use {
            name,
            instruction,
            worker,
        } => {
            let value = store.get(scope, &name).map_err(status_of)?;
            Some((instruction, value, worker))
        }
        Request::Once {
            value,
            instruction,
            worker,
        } => Some((instruction, value, worker)),
    };
    let labels = store.names(scope).map_err(status_of)?;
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
