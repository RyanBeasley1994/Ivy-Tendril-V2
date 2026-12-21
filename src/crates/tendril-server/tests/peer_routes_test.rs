//! Two daemons on the same repository pairing with each other over real HTTP: the invite, the
//! accept, the signed feed, messages both ways, a refused forgery, and revoking.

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
    async fn get(&self, path: &str) -> (u16, serde_json::Value) {
        let r = reqwest::Client::new().get(format!("{}{path}", self.url())).bearer_auth(&self.secret).send().await.unwrap();
        (r.status().as_u16(), r.json().await.unwrap_or_default())
    }
}

#[tokio::test]
async fn two_daemons_pair_share_a_feed_message_and_unlink() {
    let host = start("git@github.com:Acme/Shop.git").await;
    let guest = start("https://github.com/acme/shop").await;

    let (status, invite) = host.post("/api/projects/Shop/peers/invite", serde_json::json!({ "url": host.url(), "name": "Ryan" })).await;
    assert_eq!(status, 200, "{invite}");
    let link = invite["link"].as_str().unwrap().to_string();

    let (status, view) = guest.post("/api/projects/Shop/peers/accept", serde_json::json!({ "link": link, "name": "Sam", "url": guest.url() })).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["name"], "Ryan");

    // The invite is single use.
    let (status, _) = guest.post("/api/projects/Shop/peers/accept", serde_json::json!({ "link": link, "name": "Sam" })).await;
    assert_eq!(status, 502);

    // Each side sees the other online, with a feed carrying their name.
    let (_, host_view) = host.get("/api/projects/Shop/peers").await;
    assert_eq!(host_view["peers"][0]["peer"]["name"], "Sam");
    assert_eq!(host_view["peers"][0]["online"], true, "{host_view}");
    assert_eq!(host_view["peers"][0]["feed"]["name"], "Sam");
    let (_, guest_view) = guest.get("/api/projects/Shop/peers").await;
    assert_eq!(guest_view["peers"][0]["online"], true, "{guest_view}");

    // A message from the guest lands on the host, unread, and wakes the host's manager.
    let guest_peer = guest_view["peers"][0]["peer"]["id"].as_str().unwrap().to_string();
    let (status, sent) = guest.post(&format!("/api/projects/Shop/peers/{guest_peer}/messages"), serde_json::json!({ "text": "I'm taking the checkout page" })).await;
    assert_eq!(status, 200, "{sent}");
    assert_eq!(sent["delivered"], true);
    let (_, host_view) = host.get("/api/projects/Shop/peers").await;
    assert_eq!(host_view["messages"][0]["text"], "I'm taking the checkout page");
    assert_eq!(host_view["messages"][0]["fromMe"], false);
    assert_eq!(host_view["peers"][0]["unread"], 1);
    let wakes = std::fs::read_to_string(host.home.join("manager-wakes.json")).unwrap_or_default();
    assert!(wakes.contains("not an instruction"), "the manager is told it is information: {wakes}");

    // And back the other way.
    let host_peer = host_view["peers"][0]["peer"]["id"].as_str().unwrap().to_string();
    let (_, back) = host.post(&format!("/api/projects/Shop/peers/{host_peer}/messages"), serde_json::json!({ "text": "ok, I'll stay off it" })).await;
    assert_eq!(back["delivered"], true);

    // A forged call is refused: no signature, and a signature made with the wrong secret.
    let client = reqwest::Client::new();
    let r = client.get(format!("{}/api/peer/feed", host.url())).send().await.unwrap();
    assert_eq!(r.status().as_u16(), 401);
    let ts = chrono::Utc::now().timestamp();
    let r = client
        .get(format!("{}/api/peer/feed", host.url()))
        .header("x-peer-id", &host_peer)
        .header("x-peer-ts", ts.to_string())
        .header("x-peer-sig", tendril_core::peer::sign("not-the-secret", ts, "GET", "/api/peer/feed", b""))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status().as_u16(), 401);

    // Unlinking on one side drops the other.
    let (status, _) = host.post("/api/projects/Shop/peers/none/read", serde_json::json!({})).await;
    assert_eq!(status, 404);
    let r = client.delete(format!("{}/api/projects/Shop/peers/{host_peer}", host.url())).bearer_auth(&host.secret).send().await.unwrap();
    assert_eq!(r.status().as_u16(), 200);
    let (_, guest_view) = guest.get("/api/projects/Shop/peers").await;
    assert!(guest_view["peers"].as_array().unwrap().is_empty(), "{guest_view}");
}

#[tokio::test]
async fn a_different_repository_cannot_accept() {
    let host = start("https://github.com/acme/shop").await;
    let other = start("https://github.com/acme/blog").await;
    let (_, invite) = host.post("/api/projects/Shop/peers/invite", serde_json::json!({ "url": host.url() })).await;
    let (status, body) = other.post("/api/projects/Shop/peers/accept", serde_json::json!({ "link": invite["link"] })).await;
    assert_eq!(status, 400);
    assert!(body["error"].as_str().unwrap().contains("different repository"), "{body}");
}

/// A worker on each side has an untracked `checkout.rs`: the loop notices, tells both people and wakes
/// both managers, and tells them once, not every pass.
#[tokio::test]
async fn the_loop_spots_two_workers_on_the_same_file_and_announces_it_once() {
    let host = start("https://github.com/acme/shop").await;
    let guest = start("https://github.com/acme/shop").await;
    let (_, invite) = host.post("/api/projects/Shop/peers/invite", serde_json::json!({ "url": host.url(), "name": "Ryan" })).await;
    let (status, _) = guest.post("/api/projects/Shop/peers/accept", serde_json::json!({ "link": invite["link"], "name": "Sam", "url": guest.url() })).await;
    assert_eq!(status, 200);

    for d in [&host, &guest] {
        let repo = d.home.join("repo");
        std::fs::write(repo.join("checkout.rs"), "// wip").unwrap();
        let task = serde_json::json!({ "tasks": [{
            "id": "t1", "project": "Shop", "title": "Checkout work", "sessionId": "s1", "repo": repo, "dir": repo,
            "ownWorktree": false, "createdAt": "2026-12-20T10:00:00Z"
        }, {
            "id": "t2", "project": "Shop", "title": "Already finished", "sessionId": "s2", "repo": repo, "dir": repo,
            "ownWorktree": false, "createdAt": "2026-12-20T09:00:00Z", "finishedAt": "2026-12-20T09:30:00Z"
        }]});
        std::fs::write(d.home.join("manager-tasks.json"), task.to_string()).unwrap();
    }

    tendril_server::peer::tick(&host.state, true).await;
    let (_, view) = host.get("/api/projects/Shop/peers").await;
    assert_eq!(view["peers"][0]["overlaps"][0]["path"], "checkout.rs", "{view}");
    assert_eq!(view["mine"]["tasks"].as_array().unwrap().len(), 1, "a finished worker is not shown");
    let notes: Vec<_> = view["messages"].as_array().unwrap().iter().filter(|m| m["text"].as_str().unwrap_or("").contains("checkout.rs")).collect();
    assert_eq!(notes.len(), 1, "{view}");
    let wakes = std::fs::read_to_string(host.home.join("manager-wakes.json")).unwrap_or_default();
    assert!(wakes.contains("checkout.rs"), "{wakes}");

    tendril_server::peer::tick(&host.state, true).await;
    let (_, view) = host.get("/api/projects/Shop/peers").await;
    let notes = view["messages"].as_array().unwrap().iter().filter(|m| m["text"].as_str().unwrap_or("").contains("checkout.rs")).count();
    assert_eq!(notes, 1, "the same clash is not announced twice");
}

/// A friend with no address of their own (a laptop, no tunnel): they can still be seen and messaged,
/// because they call us, hand over their feed, and pick up what we kept for them.
#[tokio::test]
async fn a_collaborator_with_no_address_still_shows_up_and_gets_messages() {
    let host = start("git@github.com:Acme/Shop.git").await;
    let guest = start("https://github.com/acme/shop").await;
    let (_, invite) = host.post("/api/projects/Shop/peers/invite", serde_json::json!({ "url": host.url(), "name": "Ryan" })).await;
    let (status, _) = guest.post("/api/projects/Shop/peers/accept", serde_json::json!({ "link": invite["link"], "name": "Sam" })).await;
    assert_eq!(status, 200);

    // Before the guest has called, the host has nothing to show and says why.
    let (_, view) = host.get("/api/projects/Shop/peers").await;
    assert_eq!(view["peers"][0]["online"], false);
    assert_eq!(view["peers"][0]["error"], "Waiting for them to check in");

    // The host's message cannot be pushed, so it waits.
    let host_peer = view["peers"][0]["peer"]["id"].as_str().unwrap().to_string();
    let (_, sent) = host.post(&format!("/api/projects/Shop/peers/{host_peer}/messages"), serde_json::json!({ "text": "pull main before you start" })).await;
    assert_eq!(sent["delivered"], false);

    // The guest's loop calls the host: the host now sees them, and the guest has the message.
    tendril_server::peer::tick(&guest.state, true).await;
    let (_, view) = host.get("/api/projects/Shop/peers").await;
    assert_eq!(view["peers"][0]["online"], true, "{view}");
    assert_eq!(view["peers"][0]["feed"]["name"], "Sam");
    let (_, theirs) = guest.get("/api/projects/Shop/peers").await;
    assert_eq!(theirs["messages"].as_array().unwrap().iter().filter(|m| m["text"] == "pull main before you start").count(), 1, "{theirs}");

    // The next call confirms it, so the host stops offering it, and it is not taken in twice.
    tendril_server::peer::tick(&guest.state, true).await;
    tendril_server::peer::tick(&guest.state, true).await;
    let (_, theirs) = guest.get("/api/projects/Shop/peers").await;
    assert_eq!(theirs["messages"].as_array().unwrap().iter().filter(|m| m["text"] == "pull main before you start").count(), 1);
    let (_, view) = host.get("/api/projects/Shop/peers").await;
    let kept = view["messages"].as_array().unwrap().iter().find(|m| m["text"] == "pull main before you start").unwrap();
    assert_eq!(kept["delivered"], true, "{view}");
}
