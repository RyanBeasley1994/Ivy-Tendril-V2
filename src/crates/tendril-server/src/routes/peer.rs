//! Co-programming routes. The operator's side (`/api/projects/:name/peers/...`) sits behind the usual
//! bearer auth. The collaborator's side (`/api/peer/...`) is outside it on purpose: the other daemon
//! holds no bearer token, so each request is instead authenticated by the HMAC signature in
//! `tendril_core::peer`, and `/api/peer/accept` by the one-time invite token.

use crate::peer as svc;
use crate::state::AppState;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use tendril_core::config::load_config;
use tendril_core::peer::{self, Peer, PeerView};

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn project(state: &AppState, name: &str) -> Result<tendril_core::ProjectConfig, Response> {
    let settings = load_config(&state.config_path).map_err(|e| error(StatusCode::INTERNAL_SERVER_ERROR, format!("Failed to load config: {e}")))?;
    settings
        .projects
        .into_iter()
        .find(|p| p.name.eq_ignore_ascii_case(name))
        .ok_or_else(|| error(StatusCode::NOT_FOUND, format!("Project '{name}' not found")))
}

fn clean_name(name: Option<String>) -> String {
    name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(svc::default_name)
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct InviteBody {
    pub url: String,
    pub name: Option<String>,
}

/// `POST /api/projects/:name/peers/invite`
pub async fn invite_handler(State(state): State<Arc<AppState>>, Path(name): Path<String>, Json(body): Json<InviteBody>) -> Response {
    let cfg = match project(&state, &name) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let keys = peer::project_repo_keys(&cfg, &state.tendril_home);
    let Some(repo) = keys.first() else {
        return error(StatusCode::BAD_REQUEST, "This project has no git remote, so there is nothing to share a repository by");
    };
    match peer::create_invite(&state.tendril_home, &cfg.name, repo, &clean_name(body.name), &body.url) {
        Ok((link, expires)) => Json(json!({ "link": link, "expiresAt": expires })).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct AcceptBody {
    pub link: String,
    pub name: Option<String>,
    /// This daemon's own address, so the other side can reach it. Optional.
    pub url: String,
}

/// `POST /api/projects/:name/peers/accept`
pub async fn accept_handler(State(state): State<Arc<AppState>>, Path(name): Path<String>, Json(body): Json<AcceptBody>) -> Response {
    let cfg = match project(&state, &name) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let link = match peer::parse_link(&body.link) {
        Ok(l) => l,
        Err(e) => return error(StatusCode::BAD_REQUEST, e.to_string()),
    };
    let keys = peer::project_repo_keys(&cfg, &state.tendril_home);
    if !keys.contains(&link.r) {
        return error(StatusCode::BAD_REQUEST, format!("This project is a different repository from the one shared ({}). Pick the project cloned from it.", link.r));
    }
    let my_name = clean_name(body.name);
    let secret = peer::new_secret();
    let url = if body.url.trim().is_empty() {
        String::new()
    } else {
        match peer::check_address(&body.url) {
            Ok(u) => u,
            Err(e) => return error(StatusCode::BAD_REQUEST, e.to_string()),
        }
    };
    let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).redirect(reqwest::redirect::Policy::none()).build() else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "Could not start the request");
    };
    let sent = client
        .post(format!("{}/api/peer/accept", link.u))
        .json(&json!({ "token": link.t, "secret": secret, "name": my_name, "url": url, "repo": link.r }))
        .send()
        .await;
    let reply = match sent {
        Ok(r) if r.status().is_success() => r.json::<peer::AcceptReply>().await.ok(),
        Ok(r) => {
            let msg = r.json::<serde_json::Value>().await.ok().and_then(|v| v["error"].as_str().map(str::to_string)).unwrap_or_else(|| "They refused the invite".into());
            return error(StatusCode::BAD_GATEWAY, msg);
        }
        Err(_) => return error(StatusCode::BAD_GATEWAY, "Could not reach them. Their Tendril has to be online and reachable at the address in the link."),
    };
    let Some(reply) = reply else { return error(StatusCode::BAD_GATEWAY, "Their answer was unreadable") };
    match peer::store_guest(&state.tendril_home, &reply.peer_id, &cfg.name, &reply.name, &my_name, &link.u, &secret, &link.r) {
        Ok(view) => Json(view).into_response(),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// `GET /api/projects/:name/peers`: who is paired, what they are running, and the thread.
pub async fn status_handler(State(state): State<Arc<AppState>>, Path(name): Path<String>) -> Response {
    let cfg = match project(&state, &name) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let peers = peer::peers(&state.tendril_home, Some(&cfg.name));
    let mine = svc::build_feed_async(&state, &cfg.name, &svc::default_name()).await;
    let mut set = tokio::task::JoinSet::new();
    for p in peers.iter().cloned() {
        let home = state.tendril_home.clone();
        set.spawn(async move {
            let r = svc::fetch_feed(&home, &p).await;
            (p.id.clone(), r)
        });
    }
    let mut feeds = std::collections::HashMap::new();
    while let Some(Ok((id, r))) = set.join_next().await {
        feeds.insert(id, r);
    }
    let messages = peer::project_messages(&state.tendril_home, &cfg.name);
    let out: Vec<_> = peers
        .iter()
        .map(|p| {
            let (feed, err) = match feeds.remove(&p.id) {
                Some(Ok(f)) => (Some(f), None),
                Some(Err(e)) => (None, Some(e)),
                None => (None, None),
            };
            let overlaps = feed.as_ref().map(|f| peer::overlaps(&mine, f)).unwrap_or_default();
            let unread = messages.iter().filter(|m| m.peer_id == p.id && !m.read).count();
            json!({ "peer": PeerView::from(p), "online": feed.is_some(), "error": err, "feed": feed, "overlaps": overlaps, "unread": unread })
        })
        .collect();
    Json(json!({ "mine": mine, "peers": out, "messages": messages })).into_response()
}

#[derive(Deserialize)]
pub struct SendBody {
    pub text: String,
}

fn owned_peer(state: &AppState, name: &str, id: &str) -> Result<Peer, Response> {
    peer::peer(&state.tendril_home, id)
        .filter(|p| p.project.eq_ignore_ascii_case(name))
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "No such collaborator on this project"))
}

/// `POST /api/projects/:name/peers/:id/messages`
pub async fn send_handler(State(state): State<Arc<AppState>>, Path((name, id)): Path<(String, String)>, Json(body): Json<SendBody>) -> Response {
    let p = match owned_peer(&state, &name, &id) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match peer::queue_outgoing(&state.tendril_home, &p.id, &p.my_name, "message", &body.text) {
        Ok(m) => {
            if svc::send_message(&p, &m).await.is_ok() {
                peer::mark_delivered(&state.tendril_home, &m.id);
            }
            Json(peer::messages(&state.tendril_home, &p.id).into_iter().find(|x| x.id == m.id)).into_response()
        }
        Err(e) => error(StatusCode::BAD_REQUEST, e.to_string()),
    }
}

/// `POST /api/projects/:name/peers/:id/read`
pub async fn read_handler(State(state): State<Arc<AppState>>, Path((name, id)): Path<(String, String)>) -> Response {
    match owned_peer(&state, &name, &id) {
        Ok(p) => {
            peer::mark_read(&state.tendril_home, &p.id);
            Json(json!({ "ok": true })).into_response()
        }
        Err(r) => r,
    }
}

/// `DELETE /api/projects/:name/peers/:id`: unlink, and tell them so they drop their side too.
pub async fn revoke_handler(State(state): State<Arc<AppState>>, Path((name, id)): Path<(String, String)>) -> Response {
    let p = match owned_peer(&state, &name, &id) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let _ = svc::call(&p, reqwest::Method::POST, "/api/peer/revoke", Some(json!({}))).await;
    let _ = peer::revoke(&state.tendril_home, &p.id);
    Json(json!({ "ok": true })).into_response()
}

// ---------------------------------------------------------------------------------------------
// The other daemon's calls

fn verify(state: &AppState, headers: &HeaderMap, method: &Method, uri: &Uri, body: &[u8]) -> Result<Peer, Response> {
    let header = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or("");
    let ts: i64 = header("x-peer-ts").parse().unwrap_or(0);
    peer::authenticate(&state.tendril_home, header("x-peer-id"), ts, header("x-peer-sig"), method.as_str(), uri.path(), body)
        .map_err(|_| error(StatusCode::UNAUTHORIZED, "Not recognised"))
}

#[derive(Deserialize)]
pub struct TakeBody {
    pub token: String,
    pub secret: String,
    pub name: String,
    #[serde(default)]
    pub url: String,
    pub repo: String,
}

/// `POST /api/peer/accept`: a guest presents the invite token.
pub async fn peer_accept_handler(State(state): State<Arc<AppState>>, Json(b): Json<TakeBody>) -> Response {
    match peer::take_invite(&state.tendril_home, &b.token, &b.secret, &b.name, &b.url, &b.repo) {
        Ok(reply) => Json(reply).into_response(),
        Err(e) => error(StatusCode::BAD_REQUEST, e.to_string().replace("Validation error: ", "")),
    }
}

/// `GET /api/peer/feed`
pub async fn peer_feed_handler(State(state): State<Arc<AppState>>, method: Method, uri: Uri, headers: HeaderMap) -> Response {
    let p = match verify(&state, &headers, &method, &uri, b"") {
        Ok(p) => p,
        Err(r) => return r,
    };
    peer::touch(&state.tendril_home, &p.id);
    Json(svc::build_feed_async(&state, &p.project, &p.my_name).await).into_response()
}

use svc::IncomingMessage;

/// `POST /api/peer/message`
pub async fn peer_message_handler(State(state): State<Arc<AppState>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let p = match verify(&state, &headers, &method, &uri, &body) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Ok(m) = serde_json::from_slice::<IncomingMessage>(&body) else { return error(StatusCode::BAD_REQUEST, "Bad message") };
    svc::ingest(&state, &p, &m).await;
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
pub struct SyncBody {
    #[serde(default)]
    pub feed: tendril_core::peer::Feed,
    #[serde(default)]
    pub ack: Vec<String>,
}

/// `POST /api/peer/sync`: a collaborator who can reach us hands over its feed and confirms the messages
/// it holds; the reply is what we were keeping for it. Lets someone with no address take part.
pub async fn peer_sync_handler(State(state): State<Arc<AppState>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let p = match verify(&state, &headers, &method, &uri, &body) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Ok(b) = serde_json::from_slice::<SyncBody>(&body) else { return error(StatusCode::BAD_REQUEST, "Bad sync") };
    peer::store_remote_feed(&state.tendril_home, &p.id, &b.feed.sanitize());
    peer::touch(&state.tendril_home, &p.id);
    let waiting: Vec<_> = peer::take_outgoing(&state.tendril_home, &p.id, &b.ack)
        .into_iter()
        .map(|m| json!({ "id": m.id, "kind": m.kind, "text": m.text, "at": m.at }))
        .collect();
    Json(json!({ "messages": waiting })).into_response()
}

/// `POST /api/peer/revoke`: the other side unlinked.
pub async fn peer_revoke_handler(State(state): State<Arc<AppState>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    match verify(&state, &headers, &method, &uri, &body) {
        Ok(p) => {
            let _ = peer::revoke(&state.tendril_home, &p.id);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(r) => r,
    }
}
