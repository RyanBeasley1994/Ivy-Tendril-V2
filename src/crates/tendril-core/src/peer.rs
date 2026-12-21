//! Co-programming with someone else's Tendril on the same git repository.
//!
//! One person shares a project (`invite`), the other accepts the link against their own clone of the
//! same repo (`accept`), and from then on the two daemons talk to each other directly:
//!
//! - **Presence feed.** Each side serves a read-only snapshot of the missions and agents it has
//!   running ([`Feed`]). It is built from an allow-list of fields — titles, states, progress and the
//!   *paths* being touched — and never carries transcripts, prompts, secrets or costs.
//! - **Messages.** A thread per pairing, with ordinary messages and system events ("mission done").
//!   Incoming ones are untrusted data: they reach the manager as a quiet wake-up note and never as an
//!   instruction.
//! - **Overlap.** Two sides touching the same path is the one thing a collaborator most wants to hear
//!   about before it becomes a merge conflict ([`overlaps`]).
//!
//! **Trust.** The invite carries a random one-time token (stored hashed, expires in 24 hours) and the
//! address of the host. Accepting swaps a shared secret; every later request is signed with
//! HMAC-SHA256 over timestamp, method, path and body, and is refused when more than five minutes
//! old. Either side can revoke, which deletes the secret.
//!
//! **Storage.** One file, `<TendrilHome>/Peers/peers.json` (mode 0600), outside any git history.

use crate::error::{Result, TendrilError};
use crate::fs_lock::{with_file_lock, write_atomic};
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const INVITE_HOURS: i64 = 24;
pub const MAX_SKEW_SECONDS: i64 = 300;
const MAX_MESSAGES_PER_PEER: usize = 500;
const MAX_TEXT: usize = 4000;
const MAX_FILES: usize = 200;
const LINK_PREFIX: &str = "tendril-peer:v1:";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Invite {
    hash: String,
    project: String,
    repo: String,
    /// The name the host shows the guest.
    name: String,
    expires: DateTime<Utc>,
}

/// One pairing, as stored. `secret` never leaves this module except into a signature.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    pub id: String,
    /// The local project this pairing belongs to.
    pub project: String,
    /// What the other person calls themselves.
    pub name: String,
    /// What this side calls itself to them.
    pub my_name: String,
    /// The other daemon's base address. Empty when they gave none, so nothing can be pushed to them.
    #[serde(default)]
    pub url: String,
    secret: String,
    pub repo: String,
    pub paired_at: DateTime<Utc>,
    #[serde(default)]
    pub last_seen: Option<DateTime<Utc>>,
    /// Mission id → `state|passed/total` as last announced, so only changes become events.
    #[serde(default)]
    pub announced: HashMap<String, String>,
    /// Paths already reported as overlapping, so the same clash is not announced twice.
    #[serde(default)]
    pub overlap_seen: Vec<String>,
}

/// A pairing with the secret removed, for the app.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerView {
    pub id: String,
    pub project: String,
    pub name: String,
    pub my_name: String,
    pub url: String,
    pub paired_at: DateTime<Utc>,
    pub last_seen: Option<DateTime<Utc>>,
}

impl From<&Peer> for PeerView {
    fn from(p: &Peer) -> Self {
        Self {
            id: p.id.clone(),
            project: p.project.clone(),
            name: p.name.clone(),
            my_name: p.my_name.clone(),
            url: p.url.clone(),
            paired_at: p.paired_at,
            last_seen: p.last_seen,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub peer_id: String,
    pub at: DateTime<Utc>,
    pub from_me: bool,
    pub author: String,
    /// `message` or `event`.
    pub kind: String,
    pub text: String,
    /// For an outgoing message: whether the other daemon has it.
    pub delivered: bool,
    pub read: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    invites: Vec<Invite>,
    #[serde(default)]
    peers: Vec<Peer>,
    #[serde(default)]
    messages: Vec<Message>,
}

fn path(home: &Path) -> PathBuf {
    home.join("Peers").join("peers.json")
}

fn load(home: &Path) -> Store {
    std::fs::read(path(home)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn update<T>(home: &Path, f: impl FnOnce(&mut Store) -> Result<T>) -> Result<T> {
    let file = path(home);
    with_file_lock(&file, || {
        let mut store = load(home);
        let out = f(&mut store)?;
        write_atomic(&file, &serde_json::to_vec_pretty(&store)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
        }
        Ok(out)
    })
}

fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn random_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// HMAC-SHA256 (RFC 2104), hex.
pub fn hmac_hex(key: &[u8], data: &[u8]) -> String {
    const BLOCK: usize = 64;
    let mut k = if key.len() > BLOCK { Sha256::digest(key).to_vec() } else { key.to_vec() };
    k.resize(BLOCK, 0);
    let inner: Vec<u8> = k.iter().map(|b| b ^ 0x36).chain(data.iter().copied()).collect();
    let inner = Sha256::digest(&inner);
    let outer: Vec<u8> = k.iter().map(|b| b ^ 0x5c).chain(inner.iter().copied()).collect();
    Sha256::digest(&outer).iter().map(|b| format!("{b:02x}")).collect()
}

fn constant_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// What a signature covers: the timestamp, verb, path and a hash of the body.
pub fn signing_input(ts: i64, method: &str, path: &str, body: &[u8]) -> String {
    format!("{ts}\n{}\n{path}\n{}", method.to_ascii_uppercase(), sha_hex(body))
}

pub fn sign(secret: &str, ts: i64, method: &str, path: &str, body: &[u8]) -> String {
    hmac_hex(secret.as_bytes(), signing_input(ts, method, path, body).as_bytes())
}

/// Refuses an address a daemon should not be tricked into calling: anything but http(s), and the
/// link-local range cloud metadata services live in.
pub fn check_address(url: &str) -> Result<String> {
    let trimmed = url.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| TendrilError::Validation("The address must start with https:// (or http://)".into()))?;
    let host = rest.split(['/', ':', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.starts_with("169.254.") || host.contains('@') {
        return Err(TendrilError::Validation("That address cannot be used".into()));
    }
    Ok(trimmed.to_string())
}

/// `owner/repo` for GitHub-style remotes; otherwise the URL lowercased without a trailing `.git`.
pub fn repo_key(remote: &str) -> String {
    if let Some((owner, repo)) = crate::git::issues::parse_github_remote_url(remote.trim()) {
        return format!("{}/{}", owner.to_ascii_lowercase(), repo.to_ascii_lowercase());
    }
    remote.trim().trim_end_matches('/').trim_end_matches(".git").to_ascii_lowercase()
}

/// The repo keys of a project's clones, from each `origin`.
pub fn project_repo_keys(project: &crate::ProjectConfig, home: &Path) -> Vec<String> {
    let mut keys = Vec::new();
    for r in &project.repos {
        let dir = crate::config::expand_config_path(&r.path, home);
        if let Ok((0, out, _)) = crate::git::service::run_git(&["remote", "get-url", "origin"], &dir) {
            let key = repo_key(&out);
            if !key.is_empty() && !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    keys
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InviteLink {
    /// The host's address.
    pub u: String,
    /// The one-time token.
    pub t: String,
    /// The repo key both sides must share.
    pub r: String,
    /// The host's project, for display.
    pub p: String,
    /// The host's name, for display.
    pub n: String,
}

pub fn encode_link(link: &InviteLink) -> String {
    format!("{LINK_PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(link).unwrap_or_default()))
}

pub fn parse_link(text: &str) -> Result<InviteLink> {
    let body = text.trim().strip_prefix(LINK_PREFIX).ok_or_else(|| TendrilError::Validation("That is not a Tendril share link".into()))?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(body.trim())
        .map_err(|_| TendrilError::Validation("The share link is damaged".into()))?;
    let link: InviteLink = serde_json::from_slice(&bytes).map_err(|_| TendrilError::Validation("The share link is damaged".into()))?;
    check_address(&link.u)?;
    Ok(link)
}

/// Host side: makes a one-time invite for `project` and returns the link to give away.
pub fn create_invite(home: &Path, project: &str, repo: &str, my_name: &str, address: &str) -> Result<(String, DateTime<Utc>)> {
    let address = check_address(address)?;
    let token = random_token();
    let expires = Utc::now() + Duration::hours(INVITE_HOURS);
    update(home, |s| {
        s.invites.retain(|i| i.expires > Utc::now());
        s.invites.push(Invite { hash: sha_hex(token.as_bytes()), project: project.into(), repo: repo.into(), name: clip(my_name, 60), expires });
        Ok(())
    })?;
    Ok((encode_link(&InviteLink { u: address, t: token, r: repo.into(), p: project.into(), n: clip(my_name, 60) }), expires))
}

/// What the host tells the guest when the invite is taken.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptReply {
    pub peer_id: String,
    pub name: String,
}

/// Host side: a guest presents the token and the secret they chose. Consumes the invite.
pub fn take_invite(home: &Path, token: &str, secret: &str, guest_name: &str, guest_url: &str, guest_repo: &str) -> Result<AcceptReply> {
    if secret.len() < 32 {
        return Err(TendrilError::Validation("The shared secret is too short".into()));
    }
    let guest_url = if guest_url.trim().is_empty() { String::new() } else { check_address(guest_url)? };
    let hash = sha_hex(token.as_bytes());
    update(home, |s| {
        let at = s
            .invites
            .iter()
            .position(|i| constant_eq(&i.hash, &hash))
            .ok_or_else(|| TendrilError::Validation("This invite is not valid".into()))?;
        let invite = s.invites.remove(at);
        if invite.expires < Utc::now() {
            return Err(TendrilError::Validation("This invite has expired".into()));
        }
        if invite.repo != guest_repo {
            return Err(TendrilError::Validation("That project is a different repository".into()));
        }
        let id = uuid::Uuid::new_v4().to_string();
        s.peers.push(Peer {
            id: id.clone(),
            project: invite.project,
            name: clip(guest_name, 60),
            my_name: invite.name.clone(),
            url: guest_url,
            secret: secret.into(),
            repo: invite.repo,
            paired_at: Utc::now(),
            last_seen: Some(Utc::now()),
            announced: HashMap::new(),
            overlap_seen: Vec::new(),
        });
        Ok(AcceptReply { peer_id: id, name: invite.name })
    })
}

/// Guest side: records the pairing once the host has accepted.
#[allow(clippy::too_many_arguments)]
pub fn store_guest(home: &Path, id: &str, project: &str, name: &str, my_name: &str, url: &str, secret: &str, repo: &str) -> Result<PeerView> {
    update(home, |s| {
        s.peers.retain(|p| p.id != id);
        let peer = Peer {
            id: id.into(),
            project: project.into(),
            name: clip(name, 60),
            my_name: clip(my_name, 60),
            url: url.into(),
            secret: secret.into(),
            repo: repo.into(),
            paired_at: Utc::now(),
            last_seen: Some(Utc::now()),
            announced: HashMap::new(),
            overlap_seen: Vec::new(),
        };
        let view = PeerView::from(&peer);
        s.peers.push(peer);
        Ok(view)
    })
}

pub fn new_secret() -> String {
    format!("{}{}", random_token(), random_token())
}

pub fn peers(home: &Path, project: Option<&str>) -> Vec<Peer> {
    load(home).peers.into_iter().filter(|p| project.is_none_or(|n| p.project.eq_ignore_ascii_case(n))).collect()
}

pub fn peer(home: &Path, id: &str) -> Option<Peer> {
    load(home).peers.into_iter().find(|p| p.id == id)
}

pub fn revoke(home: &Path, id: &str) -> Result<bool> {
    update(home, |s| {
        let before = s.peers.len();
        s.peers.retain(|p| p.id != id);
        s.messages.retain(|m| m.peer_id != id);
        Ok(s.peers.len() != before)
    })
}

/// Checks the signature headers of an incoming request and returns the pairing it belongs to.
pub fn authenticate(home: &Path, id: &str, ts: i64, sig: &str, method: &str, path: &str, body: &[u8]) -> Result<Peer> {
    if (Utc::now().timestamp() - ts).abs() > MAX_SKEW_SECONDS {
        return Err(TendrilError::Validation("The request is too old".into()));
    }
    let peer = peer(home, id).ok_or_else(|| TendrilError::Validation("Unknown collaborator".into()))?;
    if !constant_eq(&sign(&peer.secret, ts, method, path, body), sig) {
        return Err(TendrilError::Validation("Bad signature".into()));
    }
    Ok(peer)
}

pub fn touch(home: &Path, id: &str) {
    let _ = update(home, |s| {
        if let Some(p) = s.peers.iter_mut().find(|p| p.id == id) {
            p.last_seen = Some(Utc::now());
        }
        Ok(())
    });
}

/// The headers an outgoing request to `peer` carries.
pub fn signed_headers(peer: &Peer, method: &str, path: &str, body: &[u8]) -> [(String, String); 3] {
    let ts = Utc::now().timestamp();
    [
        ("x-peer-id".into(), peer.id.clone()),
        ("x-peer-ts".into(), ts.to_string()),
        ("x-peer-sig".into(), sign(&peer.secret, ts, method, path, body)),
    ]
}

// ---------------------------------------------------------------------------------------------
// Messages

pub fn messages(home: &Path, peer_id: &str) -> Vec<Message> {
    load(home).messages.into_iter().filter(|m| m.peer_id == peer_id).collect()
}

pub fn project_messages(home: &Path, project: &str) -> Vec<Message> {
    let store = load(home);
    let ids: Vec<&str> = store.peers.iter().filter(|p| p.project.eq_ignore_ascii_case(project)).map(|p| p.id.as_str()).collect();
    store.messages.iter().filter(|m| ids.contains(&m.peer_id.as_str())).cloned().collect()
}

fn push(store: &mut Store, message: Message) {
    let peer_id = message.peer_id.clone();
    store.messages.push(message);
    let count = store.messages.iter().filter(|m| m.peer_id == peer_id).count();
    if count > MAX_MESSAGES_PER_PEER {
        let drop = count - MAX_MESSAGES_PER_PEER;
        let mut dropped = 0;
        store.messages.retain(|m| {
            if m.peer_id == peer_id && dropped < drop {
                dropped += 1;
                false
            } else {
                true
            }
        });
    }
}

/// Queues an outgoing message, to be delivered by [`mark_delivered`] once the other side has it.
pub fn queue_outgoing(home: &Path, peer_id: &str, author: &str, kind: &str, text: &str) -> Result<Message> {
    let text = text.trim();
    if text.is_empty() {
        return Err(TendrilError::Validation("A message needs some text".into()));
    }
    update(home, |s| {
        if !s.peers.iter().any(|p| p.id == peer_id) {
            return Err(TendrilError::Validation("Unknown collaborator".into()));
        }
        let m = Message {
            id: uuid::Uuid::new_v4().to_string(),
            peer_id: peer_id.into(),
            at: Utc::now(),
            from_me: true,
            author: clip(author, 60),
            kind: if kind == "event" { "event".into() } else { "message".into() },
            text: clip(text, MAX_TEXT),
            delivered: false,
            read: true,
        };
        push(s, m.clone());
        Ok(m)
    })
}

/// Where the last feed a collaborator handed over is kept, for one who has no address to be fetched from.
fn feed_path(home: &Path, peer_id: &str) -> PathBuf {
    let safe: String = peer_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    home.join("Peers").join(format!("feed-{safe}.json"))
}

/// Keeps the feed a collaborator just handed over.
pub fn store_remote_feed(home: &Path, peer_id: &str, feed: &Feed) {
    let p = feed_path(home, peer_id);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(p, serde_json::to_vec(&(Utc::now(), feed)).unwrap_or_default());
}

/// The feed a collaborator handed over, if it is no older than `max_age`.
pub fn remote_feed(home: &Path, peer_id: &str, max_age: chrono::Duration) -> Option<Feed> {
    let bytes = std::fs::read(feed_path(home, peer_id)).ok()?;
    let (at, feed): (DateTime<Utc>, Feed) = serde_json::from_slice(&bytes).ok()?;
    (Utc::now() - at <= max_age).then(|| feed.sanitize())
}

/// Messages for `peer_id` that it has not confirmed having. `acked` are ids it says it holds: those are
/// marked delivered, the rest are returned, so a lost reply only means they are sent again.
pub fn take_outgoing(home: &Path, peer_id: &str, acked: &[String]) -> Vec<Message> {
    let _ = update(home, |s| {
        for m in s.messages.iter_mut().filter(|m| m.from_me && m.peer_id == peer_id && acked.contains(&m.id)) {
            m.delivered = true;
        }
        Ok(())
    });
    load(home).messages.into_iter().filter(|m| m.from_me && !m.delivered && m.peer_id == peer_id).collect()
}

/// Ids of the messages `peer_id` sent us, newest last, to confirm to it.
pub fn held_ids(home: &Path, peer_id: &str) -> Vec<String> {
    let ids: Vec<String> = load(home).messages.into_iter().filter(|m| !m.from_me && m.peer_id == peer_id).map(|m| m.id).collect();
    let skip = ids.len().saturating_sub(200);
    ids.into_iter().skip(skip).collect()
}

pub fn undelivered(home: &Path) -> Vec<Message> {
    load(home).messages.into_iter().filter(|m| m.from_me && !m.delivered).collect()
}

pub fn mark_delivered(home: &Path, id: &str) {
    let _ = update(home, |s| {
        if let Some(m) = s.messages.iter_mut().find(|m| m.id == id) {
            m.delivered = true;
        }
        Ok(())
    });
}

/// Records a message that arrived. Returns `None` for one already seen, so a retry is harmless.
pub fn receive(home: &Path, peer_id: &str, id: &str, kind: &str, text: &str, at: DateTime<Utc>) -> Result<Option<Message>> {
    update(home, |s| {
        if s.messages.iter().any(|m| m.id == id) {
            return Ok(None);
        }
        let author = s.peers.iter().find(|p| p.id == peer_id).map(|p| p.name.clone()).ok_or_else(|| TendrilError::Validation("Unknown collaborator".into()))?;
        let at = if (Utc::now() - at).num_hours().abs() > 24 { Utc::now() } else { at };
        let m = Message {
            id: clip(id, 64),
            peer_id: peer_id.into(),
            at,
            from_me: false,
            author,
            kind: if kind == "event" { "event".into() } else { "message".into() },
            text: clip(text.trim(), MAX_TEXT),
            delivered: true,
            read: false,
        };
        push(s, m.clone());
        Ok(Some(m))
    })
}

/// A note this daemon writes into the thread itself (an overlap it noticed), not something either
/// person said.
pub fn local_event(home: &Path, peer_id: &str, text: &str) -> Result<Message> {
    update(home, |s| {
        let m = Message {
            id: uuid::Uuid::new_v4().to_string(),
            peer_id: peer_id.into(),
            at: Utc::now(),
            from_me: false,
            author: "Tendril".into(),
            kind: "event".into(),
            text: clip(text, MAX_TEXT),
            delivered: true,
            read: false,
        };
        push(s, m.clone());
        Ok(m)
    })
}

pub fn mark_read(home: &Path, peer_id: &str) {
    let _ = update(home, |s| {
        for m in s.messages.iter_mut().filter(|m| m.peer_id == peer_id) {
            m.read = true;
        }
        Ok(())
    });
}

/// Remembers what was announced so only changes become events. Returns the old and new maps' diff.
pub fn set_announced(home: &Path, peer_id: &str, announced: HashMap<String, String>, overlap_seen: Vec<String>) {
    let _ = update(home, |s| {
        if let Some(p) = s.peers.iter_mut().find(|p| p.id == peer_id) {
            p.announced = announced;
            p.overlap_seen = overlap_seen;
        }
        Ok(())
    });
}

// ---------------------------------------------------------------------------------------------
// The feed

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedMission {
    pub id: String,
    pub title: String,
    pub state: String,
    pub passed: u32,
    pub total: u32,
    /// The step in progress, when there is one.
    pub step: Option<String>,
    pub branch: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FeedTask {
    pub id: String,
    pub title: String,
    pub branch: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
}

/// Everything a collaborator may see. Add a field here only if it is safe to show to them.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub name: String,
    pub project: String,
    pub generated_at: Option<DateTime<Utc>>,
    pub missions: Vec<FeedMission>,
    pub tasks: Vec<FeedTask>,
}

impl Feed {
    /// Trims everything to a size and shape that is safe to publish.
    pub fn sanitize(mut self) -> Self {
        self.name = clip(&self.name, 60);
        for m in &mut self.missions {
            m.title = clip(&m.title, 120);
            m.step = m.step.take().map(|s| clip(&s, 120));
            m.files = clean_paths(std::mem::take(&mut m.files));
        }
        for t in &mut self.tasks {
            t.title = clip(&t.title, 120);
            t.files = clean_paths(std::mem::take(&mut t.files));
        }
        self.missions.truncate(50);
        self.tasks.truncate(50);
        self
    }
}

/// Repo-relative paths only: nothing absolute, nothing that climbs out.
fn clean_paths(paths: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = paths
        .into_iter()
        .map(|p| p.trim().replace('\\', "/"))
        .filter(|p| !p.is_empty() && !p.starts_with('/') && !p.split('/').any(|s| s == ".."))
        .map(|p| clip(&p, 300))
        .collect();
    out.sort();
    out.dedup();
    out.truncate(MAX_FILES);
    out
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Overlap {
    pub path: String,
    pub mine: Vec<String>,
    pub theirs: Vec<String>,
}

fn titles_by_path(feed: &Feed) -> HashMap<&str, Vec<String>> {
    let mut map: HashMap<&str, Vec<String>> = HashMap::new();
    for m in &feed.missions {
        for f in &m.files {
            map.entry(f.as_str()).or_default().push(m.title.clone());
        }
    }
    for t in &feed.tasks {
        for f in &t.files {
            map.entry(f.as_str()).or_default().push(t.title.clone());
        }
    }
    map
}

/// Paths both sides are changing right now.
pub fn overlaps(mine: &Feed, theirs: &Feed) -> Vec<Overlap> {
    let a = titles_by_path(mine);
    let b = titles_by_path(theirs);
    let mut out: Vec<Overlap> = a
        .iter()
        .filter_map(|(path, mine)| b.get(path).map(|theirs| Overlap { path: (*path).into(), mine: mine.clone(), theirs: theirs.clone() }))
        .collect();
    out.sort_by(|x, y| x.path.cmp(&y.path));
    out
}

/// The line `state|passed/total` that changes when a mission does something worth telling about.
pub fn mission_digest(m: &FeedMission) -> String {
    format!("{}|{}/{}", m.state, m.passed, m.total)
}

/// What changed since last announced, as short sentences, plus the new digest map.
pub fn mission_events(previous: &HashMap<String, String>, feed: &Feed) -> (Vec<String>, HashMap<String, String>) {
    let mut now = HashMap::new();
    let mut events = Vec::new();
    for m in &feed.missions {
        let digest = mission_digest(m);
        if let Some(old) = previous.get(&m.id) {
            if *old != digest {
                let old_state = old.split('|').next().unwrap_or("");
                if old_state != m.state {
                    events.push(format!("Mission \"{}\" is now {} ({}/{} steps)", m.title, m.state, m.passed, m.total));
                } else {
                    events.push(format!("Mission \"{}\" finished a step ({}/{})", m.title, m.passed, m.total));
                }
            }
        }
        now.insert(m.id.clone(), digest);
    }
    // Only announce changes once there was a baseline; the first pass just records one.
    if previous.is_empty() {
        events.clear();
    }
    (events, now)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn hmac_matches_the_rfc_4231_vector() {
        // Test case 2: key "Jefe", data "what do ya want for nothing?".
        assert_eq!(hmac_hex(b"Jefe", b"what do ya want for nothing?"), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn repo_keys_ignore_scheme_case_and_dot_git() {
        assert_eq!(repo_key("git@github.com:Acme/Shop.git"), repo_key("https://github.com/acme/shop"));
        assert_eq!(repo_key("https://git.example.com/a/b.git/"), "https://git.example.com/a/b");
    }

    #[test]
    fn addresses_must_be_http_and_not_metadata() {
        assert!(check_address("https://x.trycloudflare.com/").is_ok());
        assert!(check_address("ftp://x").is_err());
        assert!(check_address("http://169.254.169.254/latest").is_err());
        assert!(check_address("https://user@host").is_err());
    }

    #[test]
    fn an_invite_pairs_once_and_only_for_the_same_repo() {
        let h = home();
        let (link, _) = create_invite(h.path(), "Shop", "acme/shop", "Ryan", "https://host.example.com").unwrap();
        let parsed = parse_link(&link).unwrap();
        assert_eq!(parsed.p, "Shop");
        let secret = new_secret();
        assert!(take_invite(h.path(), &parsed.t, &secret, "Sam", "", "acme/other").is_err(), "wrong repo");
        // A wrong-repo attempt is refused without spending the invite.
        let reply = take_invite(h.path(), &parsed.t, &secret, "Sam", "https://sam.example.com", "acme/shop").unwrap();
        assert_eq!(reply.name, "Ryan");
        assert!(take_invite(h.path(), &parsed.t, &secret, "Sam", "", "acme/shop").is_err(), "single use");
        assert_eq!(peers(h.path(), Some("shop")).len(), 1);
    }

    #[test]
    fn short_secrets_and_expired_invites_are_refused() {
        let h = home();
        let (link, _) = create_invite(h.path(), "Shop", "acme/shop", "Ryan", "https://host.example.com").unwrap();
        let t = parse_link(&link).unwrap().t;
        assert!(take_invite(h.path(), &t, "short", "Sam", "", "acme/shop").is_err());
        update(h.path(), |s| {
            s.invites[0].expires = Utc::now() - Duration::hours(1);
            Ok(())
        })
        .unwrap();
        assert!(take_invite(h.path(), &t, &new_secret(), "Sam", "", "acme/shop").is_err());
    }

    #[test]
    fn signed_requests_verify_and_tampering_or_age_does_not() {
        let h = home();
        let secret = new_secret();
        let view = store_guest(h.path(), "p1", "Shop", "Ryan", "Sam", "", &secret, "acme/shop").unwrap();
        let p = peer(h.path(), &view.id).unwrap();
        let body = br#"{"text":"hi"}"#;
        let ts = Utc::now().timestamp();
        let sig = sign(&secret, ts, "POST", "/api/peer/message", body);
        assert!(authenticate(h.path(), "p1", ts, &sig, "POST", "/api/peer/message", body).is_ok());
        assert!(authenticate(h.path(), "p1", ts, &sig, "POST", "/api/peer/message", b"{}").is_err(), "body");
        assert!(authenticate(h.path(), "p1", ts, &sig, "GET", "/api/peer/message", body).is_err(), "method");
        let old = ts - 4000;
        assert!(authenticate(h.path(), "p1", old, &sign(&secret, old, "POST", "/x", body), "POST", "/x", body).is_err(), "age");
        assert!(authenticate(h.path(), "nope", ts, &sig, "POST", "/api/peer/message", body).is_err());
        let _ = p;
    }

    #[test]
    fn messages_dedupe_and_revoking_removes_the_thread() {
        let h = home();
        store_guest(h.path(), "p1", "Shop", "Ryan", "Sam", "", &new_secret(), "acme/shop").unwrap();
        let at = Utc::now();
        assert!(receive(h.path(), "p1", "m1", "message", "hello", at).unwrap().is_some());
        assert!(receive(h.path(), "p1", "m1", "message", "hello", at).unwrap().is_none());
        assert!(receive(h.path(), "ghost", "m2", "message", "x", at).is_err());
        let out = queue_outgoing(h.path(), "p1", "Sam", "message", "hi back").unwrap();
        assert_eq!(undelivered(h.path()).len(), 1);
        mark_delivered(h.path(), &out.id);
        assert!(undelivered(h.path()).is_empty());
        assert_eq!(project_messages(h.path(), "shop").len(), 2);
        assert!(queue_outgoing(h.path(), "p1", "Sam", "message", "  ").is_err());
        assert!(revoke(h.path(), "p1").unwrap());
        assert!(project_messages(h.path(), "shop").is_empty());
    }

    #[test]
    fn the_feed_only_carries_relative_paths_and_overlap_names_both_sides() {
        let mine = Feed {
            name: "Ryan".into(),
            missions: vec![FeedMission { id: "1".into(), title: "SSO".into(), state: "Running".into(), files: vec!["src/auth.rs".into(), "/etc/passwd".into(), "../x".into()], ..Default::default() }],
            ..Default::default()
        }
        .sanitize();
        assert_eq!(mine.missions[0].files, vec!["src/auth.rs".to_string()]);
        let theirs = Feed { tasks: vec![FeedTask { id: "t".into(), title: "Fix login".into(), branch: None, files: vec!["src/auth.rs".into()] }], ..Default::default() };
        let o = overlaps(&mine, &theirs);
        assert_eq!(o.len(), 1);
        assert_eq!(o[0].mine, vec!["SSO".to_string()]);
        assert_eq!(o[0].theirs, vec!["Fix login".to_string()]);
    }

    #[test]
    fn only_changes_after_a_baseline_become_events() {
        let m = |state: &str, passed| Feed { missions: vec![FeedMission { id: "1".into(), title: "SSO".into(), state: state.into(), passed, total: 5, ..Default::default() }], ..Default::default() };
        let (first, base) = mission_events(&HashMap::new(), &m("Running", 1));
        assert!(first.is_empty());
        let (step, base) = mission_events(&base, &m("Running", 2));
        assert_eq!(step.len(), 1);
        assert!(step[0].contains("finished a step"));
        let (done, _) = mission_events(&base, &m("Completed", 5));
        assert!(done[0].contains("now Completed"));
    }
}
