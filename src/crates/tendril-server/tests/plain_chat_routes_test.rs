//! Plain chats: a manager tab that is bare Claude Code until it is handed over.

use std::path::PathBuf;
use std::sync::Arc;
use tendril_core::config::MasterGuard;
use tendril_server::{create_router, AppState};

struct Daemon {
    home: PathBuf,
    port: u16,
    secret: String,
    state: Arc<AppState>,
    _guard: MasterGuard,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

async fn start(remote: &str) -> Daemon {
    let home = std::env::temp_dir().join(format!("tendril-peer-{}", uuid::Uuid::new_v4().simple()));
    let repo = home.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    for args in [vec!["init", "-q"], vec!["remote", "add", "origin", remote]] {
        assert!(std::process::Command::new("git").args(&args).current_dir(&repo).status().unwrap().success());
    }
    std::fs::write(home.join("config.yaml"), format!("projects:\n  - name: Shop\n    repos:\n      - path: {}\n", repo.display())).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let secret = tendril_core::config::generate_bearer_secret();
    let guard = MasterGuard::acquire(&home, port, &secret, "127.0.0.1", "http").unwrap();
    let plans = home.join("Plans");
    std::fs::create_dir_all(&plans).unwrap();
    let state = Arc::new(AppState::with_plans_dir(home.clone(), plans, secret.clone()));
    let app = create_router(state.clone());
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).with_graceful_shutdown(async move { let _ = rx.await; }).await;
    });
    Daemon { home, port, secret, state, _guard: guard, stop: Some(tx) }
}

impl Daemon {
    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    async fn post(&self, path: &str, body: serde_json::Value) -> (u16, serde_json::Value) {
        let r = reqwest::Client::new().post(format!("{}{path}", self.url())).bearer_auth(&self.secret).json(&body).send().await.unwrap();
        (r.status().as_u16(), r.json().await.unwrap_or_default())
    }
}


#[tokio::test]
async fn a_plain_tab_is_bare_and_a_handoff_needs_a_goal_and_a_plain_tab() {
    let d = start("https://github.com/acme/shop").await;
    let (status, tab) = d.post("/api/projects/Shop/manager/tabs", serde_json::json!({ "plain": true })).await;
    assert_eq!(status, 200, "{tab}");
    assert_eq!(tab["plain"], true);
    assert_eq!(tab["title"], "Chat");
    let session = tab["sessionId"].as_str().unwrap().to_string();

    // It works in the project's checkout and carries no briefing.
    let dir = tendril_core::chat::plain::directory(&d.home, &session).expect("a plain marker");
    assert!(dir.ends_with("repo"), "{dir:?}");
    let has_briefing = d
        .state
        .chat_manager
        .inspect_session(&session, |s| s.messages.iter().any(|m| tendril_core::chat::manager_brief::is_briefing(&m.content)))
        .await
        .unwrap();
    assert!(!has_briefing, "a plain chat is not briefed");

    // The app opens it the way it opens every conversation: the latest 60 messages of the session.
    let r = reqwest::Client::new().get(format!("{}/api/chat/sessions/{session}?tail=60", d.url())).bearer_auth(&d.secret).send().await.unwrap();
    let status = r.status().as_u16();
    let opened: serde_json::Value = r.json().await.unwrap_or_default();
    assert_eq!(status, 200, "an empty plain chat must open: {opened}");
    assert_eq!(opened["id"], session);

    // A hand-off with nothing to do is refused, and a normal manager tab cannot be handed off.
    let id = tab["id"].as_str().unwrap();
    let (status, _) = d.post(&format!("/api/projects/Shop/manager/tabs/{id}"), serde_json::json!({ "action": "handoff", "goal": "  " })).await;
    assert_eq!(status, 400);
    let (_, manager) = d.post("/api/projects/Shop/manager/tabs", serde_json::json!({})).await;
    assert!(manager.get("plain").is_none(), "{manager}");
    let mid = manager["id"].as_str().unwrap();
    let (status, body) = d.post(&format!("/api/projects/Shop/manager/tabs/{mid}"), serde_json::json!({ "action": "handoff", "goal": "ship it" })).await;
    assert_eq!(status, 400, "{body}");
    assert!(tendril_core::chat::plain::directory(&d.home, &session).is_some(), "a refused hand-off leaves the chat plain");
}
