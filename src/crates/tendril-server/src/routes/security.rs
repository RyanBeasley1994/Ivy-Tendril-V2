//! `/api/security/dashboard-link`: mints a fresh one-time access token for the Strix viewer
//! dashboard (a separate container coding-env runs) and hands the frontend the path+query to
//! open. Only enabled when `TENDRIL_STRIX_DATA` names the volume shared with that container.
//!
//! Tendril no longer has its own scan launcher or results viewer; the viewer dashboard is the
//! only UI. This route exists so the Security button never hands out the viewer's long-lived
//! session token directly: it reads that token from `runner.json` (written by coding-env's
//! `strix/runner.py`), exchanges it for a single-use token good for ~120 seconds, and returns
//! only that.

use crate::state::AppState;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The port the Strix viewer listens on inside coding-env's compose network, and the port
/// `TENDRIL_FORWARD_UPSTREAMS` already maps for the desktop app's port forwards.
pub const VIEWER_PORT: u16 = 8089;

fn data_dir() -> Option<PathBuf> {
    std::env::var("TENDRIL_STRIX_DATA").ok().filter(|p| !p.trim().is_empty()).map(PathBuf::from)
}

fn read_json(path: &FsPath) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// The viewer's long-lived session token, parsed out of `runner.json`'s `viewer` field (a
/// path+query string like `/?token=<secret>`, not a full URL).
fn viewer_session_token(dir: &FsPath) -> Result<String, String> {
    let runner = read_json(&dir.join("runner.json")).ok_or("The scanner is not running")?;
    let viewer = runner.get("viewer").and_then(Value::as_str).ok_or("The scanner has no dashboard to open yet")?;
    let query = viewer.split_once('?').map(|(_, q)| q).unwrap_or("");
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(k, _)| *k == "token")
        .map(|(_, v)| v.to_string())
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "The scanner's dashboard link has no token".to_string())
}

/// Exchanges the viewer's long-lived session token for a fresh one-time token, by calling the
/// viewer's own minting endpoint over the compose network.
async fn mint_one_time_token(base_url: &str, session_token: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| format!("failed to build http client: {e}"))?;
    let response = client
        .post(format!("{base_url}/api/launch-token"))
        .header("X-Viewer-Launch-Key", session_token)
        .send()
        .await
        .map_err(|e| format!("could not reach the dashboard: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("the dashboard refused the request ({})", response.status()));
    }
    let body: Value = response.json().await.map_err(|e| format!("the dashboard sent back something unexpected: {e}"))?;
    body.get("token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "the dashboard did not return a token".to_string())
}

pub async fn dashboard_link(dir: &FsPath, viewer_base_url: &str) -> Result<Value, String> {
    let session_token = viewer_session_token(dir)?;
    let token = mint_one_time_token(viewer_base_url, &session_token).await?;
    Ok(json!({ "port": VIEWER_PORT, "path": format!("/?token={token}") }))
}

fn bad(status: StatusCode, message: impl ToString) -> Response {
    (status, Json(json!({ "error": message.to_string() }))).into_response()
}

pub async fn dashboard_link_handler(State(_state): State<Arc<AppState>>) -> Response {
    let Some(dir) = data_dir() else {
        return bad(StatusCode::SERVICE_UNAVAILABLE, "The Strix scanner is not set up on this server");
    };
    match dashboard_link(&dir, &format!("http://strix:{VIEWER_PORT}")).await {
        Ok(link) => Json(link).into_response(),
        Err(e) => bad(StatusCode::BAD_GATEWAY, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    /// A tiny one-shot HTTP mock: accepts one connection, reads the request, asserts the auth
    /// header, and replies with the given body. Runs on a background thread so the async test
    /// can hit it over real TCP, the same way the handler will hit the real viewer.
    fn mock_launch_token_server(expected_key: &'static str, status_line: &'static str, response_body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let request = String::from_utf8_lossy(&buf[..n]).to_lowercase();
            assert!(request.contains(&format!("x-viewer-launch-key: {expected_key}")), "{request}");
            let response = format!("{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}", response_body.len());
            stream.write_all(response.as_bytes()).unwrap();
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn mints_a_one_time_token_from_the_viewer_s_long_lived_one() {
        let d = dir();
        std::fs::write(d.path().join("runner.json"), r#"{"viewer":"/?token=secret-session"}"#).unwrap();
        let base = mock_launch_token_server("secret-session", "HTTP/1.1 200 OK", r#"{"token":"one-time-abc","expires_in":120.0}"#);
        let link = dashboard_link(d.path(), &base).await.unwrap();
        assert_eq!((link["port"].as_u64(), link["path"].as_str()), (Some(VIEWER_PORT as u64), Some("/?token=one-time-abc")));
    }

    #[tokio::test]
    async fn no_runner_json_is_a_clear_error_not_a_panic() {
        let d = dir();
        assert!(dashboard_link(d.path(), "http://127.0.0.1:1").await.unwrap_err().contains("not running"));
    }

    #[tokio::test]
    async fn a_runner_json_with_no_viewer_field_is_a_clear_error() {
        let d = dir();
        std::fs::write(d.path().join("runner.json"), r#"{"ready":true}"#).unwrap();
        assert!(dashboard_link(d.path(), "http://127.0.0.1:1").await.unwrap_err().contains("dashboard"));
    }

    #[tokio::test]
    async fn the_viewer_refusing_the_exchange_is_reported_not_panicked() {
        let d = dir();
        std::fs::write(d.path().join("runner.json"), r#"{"viewer":"/?token=wrong"}"#).unwrap();
        let base = mock_launch_token_server("wrong", "HTTP/1.1 403 Forbidden", r#"{"error":"forbidden"}"#);
        assert!(dashboard_link(d.path(), &base).await.unwrap_err().contains("refused"));
    }

    #[tokio::test]
    async fn an_unreachable_viewer_is_reported_not_panicked() {
        let d = dir();
        std::fs::write(d.path().join("runner.json"), r#"{"viewer":"/?token=secret-session"}"#).unwrap();
        // Nothing listens here: the connection itself fails.
        let err = dashboard_link(d.path(), "http://127.0.0.1:1").await.unwrap_err();
        assert!(err.contains("reach"), "{err}");
    }
}
