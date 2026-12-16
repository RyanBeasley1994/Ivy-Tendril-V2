//! Only a daemon launched by the release supervisor advertises this capability.
//! The operator can request a build, never specify a command, repository or ref.
use crate::state::AppState;
use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Build {
    publish: bool,
    revision: String,
}

type Reply = Result<Json<Value>, StatusCode>;

pub async fn idle(State(state): State<Arc<AppState>>) -> Reply {
    let idle = state
        .job_manager
        .list_non_terminal_jobs()
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .is_empty()
        && state.chat_manager.generating_ids().await.is_empty()
        && !crate::pty::has_sessions();
    Ok(Json(json!({"idle":idle, "pid":std::process::id()})))
}

pub async fn status() -> Reply {
    forward(None).await
}

pub async fn start(Json(build): Json<Build>) -> Reply {
    if build.revision.len() != 40 || !build.revision.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    forward(Some(build)).await
}

async fn forward(build: Option<Build>) -> Reply {
    let port = std::env::var("TENDRIL_RELEASE_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok());
    let token = std::env::var("TENDRIL_RELEASE_TOKEN").unwrap_or_default();
    let Some(port) = port.filter(|_| !token.is_empty()) else {
        return if build.is_some() {
            Err(StatusCode::FORBIDDEN)
        } else {
            Ok(Json(Value::Null))
        };
    };
    let unavailable = StatusCode::SERVICE_UNAVAILABLE;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| unavailable)?;
    let url = format!("http://127.0.0.1:{port}/releases");
    let request = match build {
        Some(build) => client.post(url).json(&build),
        None => client.get(url),
    };
    let response = request
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| unavailable)?;
    if !response.status().is_success() {
        return Err(response.status());
    }
    Ok(Json(response.json().await.map_err(|_| unavailable)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn rejects_command_and_ref_injection() {
        assert!(serde_json::from_value::<Build>(
            json!({"publish":true,"revision":"a".repeat(40),"branch":"other"})
        )
        .is_err());
        let result = start(Json(Build {
            publish: true,
            revision: "--help".into(),
        }))
        .await;
        assert_eq!(result.unwrap_err(), StatusCode::BAD_REQUEST);
    }
}
