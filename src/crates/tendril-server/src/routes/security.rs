//! `/api/security/*`: the Security view's backend for the Strix scanner that coding-env runs in a container
//! of its own. Only enabled when `TENDRIL_STRIX_DATA` names the volume shared with that container.
//!
//! Nothing here talks to Docker or to Strix. Tendril writes small files (the model settings, queued
//! scans, a stop marker) and reads the files the runner writes back (heartbeat, status, log, reports).
//! The runner validates every scan again, strictly, so a bad request cannot reach Strix: code targets
//! must sit inside the repos folder, URLs need the owner confirmation, spend and time are capped.
//! See `strix/runner.py` in coding-env.
//!
//! The model's API key is written to `config.json` (owner-only) and never returned: reads say only
//! whether one is set.

use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;

/// The strix-web network's subnet (fixed in coding-env's docker-compose.yml so a firewall rule can name it).
const WEB_SUBNET: &str = "172.31.77.0/24";
/// A runner heartbeat older than this means the container is not running.
const HEARTBEAT_FRESH_SECS: u64 = 30;
const MAX_TARGETS: usize = 50;

/// The one-time rule for the server host: keeps URL-scan sandboxes to the public internet. It drops the
/// strix-web subnet's traffic to private, link-local, tailnet and loopback ranges, then allows the subnet's
/// own traffic (the sandbox and the Strix container talk over it). Idempotent; rules last until the host's
/// firewall is reset, so the Security view offers to re-check after a reboot.
pub fn firewall_command() -> String {
    format!(
        "sudo sh -c 'for d in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8; do \
iptables -C DOCKER-USER -s {WEB_SUBNET} -d $d -j DROP 2>/dev/null || iptables -I DOCKER-USER -s {WEB_SUBNET} -d $d -j DROP; done; \
iptables -C DOCKER-USER -s {WEB_SUBNET} -d {WEB_SUBNET} -j ACCEPT 2>/dev/null || iptables -I DOCKER-USER -s {WEB_SUBNET} -d {WEB_SUBNET} -j ACCEPT'"
    )
}

/// Run on the server host to confirm the rule works: a throwaway container on the web network tries to
/// reach the host's own address. "blocked" is the good answer.
pub fn firewall_test_command() -> String {
    "docker run --rm --network coding-env_strix-web alpine sh -c \"nc -zw3 $(hostname -I | awk '{print $1}') 22 && echo REACHABLE || echo blocked\"".to_string()
}

fn data_dir() -> Option<PathBuf> {
    std::env::var("TENDRIL_STRIX_DATA").ok().filter(|p| !p.trim().is_empty()).map(PathBuf::from)
}

fn read_json(path: &FsPath) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn write_json_atomic(path: &FsPath, value: &Value, private: bool) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = private;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn mtime_secs(path: &FsPath) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A scan id is a folder name: letters, digits and dashes only, so it can never leave the data folder.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Strix names its own run folders (`propsuite-com_4511`), so underscores are allowed there too. Still one
/// plain folder name: no dots, slashes or anything that could leave the data folder.
pub fn valid_run_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 120 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

// ---------------------------------------------------------------------------------------------
// Model settings
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelBody {
    pub route: String,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub chat_completions: Option<bool>,
    /// Dollars per million tokens. Strix enforces the spend cap from its own price guess unless it is told
    /// the real prices, and a wrong guess stops a scan far below the cap (or lets it run past it).
    pub input_cost_per_mtok: Option<f64>,
    pub output_cost_per_mtok: Option<f64>,
    pub cached_input_cost_per_mtok: Option<f64>,
}

pub fn save_model(dir: &FsPath, body: &ModelBody) -> Result<(), String> {
    let path = dir.join("config.json");
    let existing = read_json(&path).unwrap_or_else(|| json!({}));
    let mut config = json!({ "route": body.route });
    match body.route.as_str() {
        "chatgpt" => {
            if let Some(model) = body.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                config["model"] = json!(model);
            }
        }
        "anthropic" | "custom" => {
            let model = body.model.as_deref().map(str::trim).filter(|m| !m.is_empty()).ok_or("Enter the model name")?;
            config["model"] = json!(model);
            // Blank means keep the key already saved, so editing the model does not need it re-typed.
            let key = body.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()).map(str::to_string)
                .or_else(|| existing.get("apiKey").and_then(Value::as_str).map(str::to_string))
                .ok_or("Paste the API key")?;
            config["apiKey"] = json!(key);
            for (field, value) in [
                ("inputCostPerMtok", body.input_cost_per_mtok),
                ("outputCostPerMtok", body.output_cost_per_mtok),
                ("cachedInputCostPerMtok", body.cached_input_cost_per_mtok),
            ] {
                match value {
                    Some(v) if v.is_finite() && v >= 0.0 => config[field] = json!(v),
                    Some(_) => return Err("Prices must be numbers of dollars per million tokens, zero or more".to_string()),
                    None => {}
                }
            }
            if body.route == "custom" {
                let base = body.base_url.as_deref().map(str::trim).filter(|b| !b.is_empty()).ok_or("Enter the API base URL")?;
                if !(base.starts_with("https://") || base.starts_with("http://")) {
                    return Err("The base URL must start with https:// or http://".to_string());
                }
                config["baseUrl"] = json!(base);
                config["chatCompletions"] = json!(body.chat_completions.unwrap_or(true));
            }
        }
        _ => return Err("Choose ChatGPT subscription, Anthropic or a custom API".to_string()),
    }
    write_json_atomic(&path, &config, true)
}

/// The saved model settings with the key replaced by `hasKey`.
pub fn model_view(dir: &FsPath) -> Value {
    let config = read_json(&dir.join("config.json")).unwrap_or_else(|| json!({}));
    json!({
        "route": config.get("route"),
        "model": config.get("model"),
        "baseUrl": config.get("baseUrl"),
        "chatCompletions": config.get("chatCompletions"),
        "inputCostPerMtok": config.get("inputCostPerMtok"),
        "outputCostPerMtok": config.get("outputCostPerMtok"),
        "cachedInputCostPerMtok": config.get("cachedInputCostPerMtok"),
        "hasKey": config.get("apiKey").and_then(Value::as_str).is_some_and(|k| !k.is_empty()),
    })
}

// ---------------------------------------------------------------------------------------------
// Targets and scans
// ---------------------------------------------------------------------------------------------

pub fn save_targets(dir: &FsPath, targets: &Value) -> Result<(), String> {
    let list = targets.as_array().ok_or("targets must be a list")?;
    if list.len() > MAX_TARGETS {
        return Err(format!("At most {MAX_TARGETS} targets"));
    }
    let mut clean = Vec::new();
    for target in list {
        let kind = target.get("type").and_then(Value::as_str).unwrap_or("");
        let value = target.get("value").and_then(Value::as_str).unwrap_or("").trim();
        if !matches!(kind, "code" | "url") || value.is_empty() || value.len() > 500 {
            return Err("Each target needs a type (code or url) and a value".to_string());
        }
        let label = target.get("label").and_then(Value::as_str).unwrap_or("").trim();
        clean.push(json!({ "type": kind, "value": value, "label": label.chars().take(80).collect::<String>() }));
    }
    write_json_atomic(&dir.join("targets.json"), &Value::Array(clean), false)
}

/// Tendril sees the repos at `/workspace`; the Strix container mounts them at the host's own path (Docker
/// resolves bind-mount paths on the host), which coding-env passes in `TENDRIL_HOST_REPOS_PATH`.
pub fn host_path(value: &str, host_root: Option<&str>) -> String {
    let Some(root) = host_root.map(|r| r.trim_end_matches('/')).filter(|r| !r.is_empty()) else { return value.to_string() };
    match value.strip_prefix("/workspace") {
        Some("") => root.to_string(),
        Some(rest) if rest.starts_with('/') => format!("{root}{rest}"),
        _ => value.to_string(),
    }
}

/// Strix can only reach the repos mount (`/workspace` here). A project's own checkout lives in the Tendril
/// home, which the scanner cannot see, so a code target outside `/workspace` is copied to
/// `/workspace/.strix-scans/<name>` (a fresh copy each scan, without `.git` and build folders) and that copy
/// is what gets scanned. Targets already under `/workspace`, and anything that is not a folder, pass through.
pub fn stage_code_target(value: &str) -> Result<String, String> {
    stage_code_target_in(value, FsPath::new("/workspace"))
}

fn stage_code_target_in(value: &str, workspace: &FsPath) -> Result<String, String> {
    let src = FsPath::new(value);
    if src.is_dir() {
        pull_latest(src);
    }
    if value.starts_with("/workspace") || !workspace.is_dir() || !src.is_dir() {
        return Ok(value.to_string());
    }
    let real = std::fs::canonicalize(src).map_err(|e| format!("Cannot read {value}: {e}"))?;
    let parts: Vec<String> = real
        .components()
        .rev()
        .take(2)
        .map(|c| c.as_os_str().to_string_lossy().chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' { ch } else { '-' }).collect())
        .collect();
    let name = parts.into_iter().rev().collect::<Vec<_>>().join("-");
    let dest = workspace.join(".strix-scans").join(&name);
    let _ = std::fs::remove_dir_all(&dest);
    let mut budget: u64 = 2 * 1024 * 1024 * 1024;
    // A git checkout copies what git would show (tracked, plus untracked and not ignored), which leaves out
    // every ignored build, cache and dependency folder however it is named.
    let listed = if real.join(".git").exists() { git_file_list(&real) } else { None };
    match listed {
        Some(files) => copy_listed(&real, &dest, &files, &mut budget),
        None => copy_tree(&real, &dest, &mut budget),
    }
    .map_err(|e| format!("Could not copy {value} for the scan: {e}"))?;
    Ok(format!("/workspace/.strix-scans/{name}"))
}

/// Brings a git checkout up to date before it's scanned, so results reflect what's on the remote
/// rather than a stale local copy. Best-effort: a repo with no remote, a detached HEAD, or local
/// changes that would block a fast-forward is scanned as it stands instead of failing the scan.
fn pull_latest(repo: &FsPath) {
    if !repo.join(".git").exists() {
        return;
    }
    let _ = std::process::Command::new("git").arg("-C").arg(repo).args(["pull", "--ff-only"]).output();
}

/// Files over this size are binaries, dumps or archives, not code a scan needs.
const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;

fn git_file_list(repo: &FsPath) -> Option<Vec<String>> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).split('\0').filter(|f| !f.is_empty()).map(str::to_string).collect())
}

fn copy_listed(from: &FsPath, to: &FsPath, files: &[String], budget: &mut u64) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    for rel in files {
        if rel.split('/').any(|c| c == "..") {
            continue;
        }
        let src = from.join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&src) else { continue };
        if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
            continue;
        }
        if meta.len() > *budget {
            return Err("the tracked files are over 2 GB".to_string());
        }
        *budget -= meta.len();
        let dst = to.join(rel);
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::copy(&src, &dst).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn copy_tree(from: &FsPath, to: &FsPath, budget: &mut u64) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(from).map_err(|e| e.to_string())?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if matches!(name.as_str(), ".git" | "node_modules" | "target" | ".venv" | "__pycache__" | ".next" | "dist") {
                continue;
            }
            copy_tree(&entry.path(), &to.join(&name), budget)?;
        } else if kind.is_file() {
            let len = entry.metadata().map_err(|e| e.to_string())?.len();
            if len > MAX_FILE_BYTES {
                continue;
            }
            if len > *budget {
                return Err("the folder is over 2 GB once build folders are left out".to_string());
            }
            *budget -= len;
            std::fs::copy(entry.path(), to.join(&name)).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Continues a stopped or failed scan where it left off: same Strix run, same targets, new caps. Strix
/// restores the targets and the agent team from the run itself, so the job only names the run.
fn create_resume(dir: &FsPath, of: &str, body: &Value) -> Result<String, String> {
    if !valid_id(of) {
        return Err("That is not a scan id".to_string());
    }
    let status = read_json(&dir.join("runs").join(of).join("status.json")).ok_or("No such scan")?;
    // "done" counts: Strix exits cleanly when it hits its spend cap, so a scan cut short by the cap looks finished.
    if !matches!(status["state"].as_str(), Some("done" | "failed" | "stopped")) {
        return Err("A scan that is still running cannot be resumed".to_string());
    }
    let run = status["strixRun"].as_str().filter(|n| valid_run_name(n)).ok_or("This scan never started its Strix run, so there is nothing to resume")?;
    let original = job_for(dir, of).ok_or("The original scan is gone")?;
    let config = read_json(&dir.join("config.json")).ok_or("Choose a model first")?;
    if config.get("route").and_then(Value::as_str).is_none() {
        return Err("Choose a model first".to_string());
    }
    let id = format!("{}-{}", now_secs(), &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let mut job = json!({ "resume": run, "targets": original["targets"], "mode": original.get("mode").cloned().unwrap_or(json!("quick")) });
    if let Some(v) = original.get("confirmedOwner") {
        job["confirmedOwner"] = v.clone();
    }
    for key in ["budget", "minutes", "instruction"] {
        if let Some(v) = body.get(key) {
            job[key] = v.clone();
        }
    }
    write_json_atomic(&dir.join("jobs").join(format!("{id}.json")), &job, false)?;
    Ok(id)
}

pub fn create_scan(dir: &FsPath, body: &Value) -> Result<String, String> {
    if let Some(of) = body.get("resumeOf").and_then(Value::as_str) {
        return create_resume(dir, of, body);
    }
    let targets = body.get("targets").and_then(Value::as_array).filter(|t| !t.is_empty()).ok_or("Choose at least one target")?;
    for target in targets {
        let kind = target.get("type").and_then(Value::as_str).unwrap_or("");
        if !matches!(kind, "code" | "url") || target.get("value").and_then(Value::as_str).unwrap_or("").trim().is_empty() {
            return Err("Each target needs a type (code or url) and a value".to_string());
        }
    }
    let config = read_json(&dir.join("config.json")).ok_or("Choose a model first")?;
    if config.get("route").and_then(Value::as_str).is_none() {
        return Err("Choose a model first".to_string());
    }
    let id = format!("{}-{}", now_secs(), &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let host_root = std::env::var("TENDRIL_HOST_REPOS_PATH").ok();
    let mut staged: Vec<Value> = Vec::new();
    for t in targets {
        staged.push(match (t.get("type").and_then(Value::as_str), t.get("value").and_then(Value::as_str)) {
            (Some("code"), Some(v)) => {
                let visible = stage_code_target(v.trim())?;
                json!({ "type": "code", "value": host_path(&visible, host_root.as_deref()) })
            }
            _ => t.clone(),
        });
    }
    let targets = staged;
    let mut job = json!({ "targets": targets });
    for key in ["mode", "budget", "minutes", "instruction", "confirmedOwner"] {
        if let Some(v) = body.get(key) {
            job[key] = v.clone();
        }
    }
    std::fs::create_dir_all(dir.join("jobs")).map_err(|e| e.to_string())?;
    write_json_atomic(&dir.join("jobs").join(format!("{id}.json")), &job, false)?;
    Ok(id)
}

fn job_for(dir: &FsPath, id: &str) -> Option<Value> {
    read_json(&dir.join("jobs").join(format!("{id}.json"))).or_else(|| read_json(&dir.join("jobs").join(format!("{id}.json.done"))))
}

/// The Strix run folder a scan produced, once the runner has recorded which one it is.
fn strix_run_dir(dir: &FsPath, status: Option<&Value>) -> Option<PathBuf> {
    let name = status?.get("strixRun")?.as_str().filter(|n| valid_run_name(n))?;
    Some(dir.join("work").join("strix_runs").join(name))
}

/// A finding id the viewer files a hand-off under: the same shape the viewer accepts.
fn valid_finding_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && !id.contains("..") && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Findings the dashboard's "Send to Tendril manager" button left for us (`manager/<finding>.json` in the
/// run folder), each with the message to send and whether it has gone yet.
fn manager_requests(run_dir: &FsPath) -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir(run_dir.join("manager")) else { return Vec::new() };
    let mut found: Vec<Value> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| read_json(&e.path()))
        .filter(|v| v["finding_id"].as_str().is_some_and(valid_finding_id))
        .collect();
    found.sort_by(|a, b| a["requested_at"].as_f64().partial_cmp(&b["requested_at"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    found
}

/// Records that a handed-over finding is now in a project manager's chat, so neither side sends it again.
pub fn ack_manager_request(dir: &FsPath, id: &str, finding: &str, project: &str) -> Result<(), String> {
    if !valid_id(id) || !valid_finding_id(finding) {
        return Err("Not a valid scan or finding".to_string());
    }
    let status = read_json(&dir.join("runs").join(id).join("status.json"));
    let run_dir = strix_run_dir(dir, status.as_ref()).ok_or("This scan has no Strix run")?;
    let path = run_dir.join("manager").join(format!("{finding}.json"));
    let mut record = read_json(&path).ok_or("That finding was not handed over")?;
    record["status"] = json!("sent");
    record["sent_at"] = json!(now_secs());
    record["project"] = json!(project);
    write_json_atomic(&path, &record, false)
}

fn scan_entry(dir: &FsPath, id: &str) -> Value {
    let status = read_json(&dir.join("runs").join(id).join("status.json"));
    let pending = strix_run_dir(dir, status.as_ref())
        .map(|run| manager_requests(&run).iter().filter(|r| r["status"] != "sent").count())
        .unwrap_or(0);
    let job = job_for(dir, id).unwrap_or_else(|| json!({}));
    let created = id.split('-').next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    json!({
        "id": id,
        "state": status.as_ref().and_then(|s| s.get("state")).and_then(Value::as_str).unwrap_or("queued"),
        "createdAt": created,
        "targets": job.get("targets"),
        "mode": job.get("mode"),
        "status": status,
        // Findings waiting to be sent to a project manager, so the view knows which scans to open.
        "managerPending": pending,
    })
}

pub fn list_scans(dir: &FsPath) -> Vec<Value> {
    let mut ids = std::collections::BTreeSet::new();
    for sub in ["jobs", "runs"] {
        if let Ok(entries) = std::fs::read_dir(dir.join(sub)) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let id = name.strip_suffix(".json.done").or_else(|| name.strip_suffix(".json")).unwrap_or(&name).to_string();
                if valid_id(&id) && !name.ends_with(".cancel") && !name.ends_with(".tmp") {
                    ids.insert(id);
                }
            }
        }
    }
    let mut scans: Vec<Value> = ids.iter().map(|id| scan_entry(dir, id)).collect();
    scans.sort_by(|a, b| b["createdAt"].as_u64().cmp(&a["createdAt"].as_u64()));
    scans.truncate(200);
    scans
}

fn tail(text: &str, max: usize) -> String {
    let skip = text.chars().count().saturating_sub(max);
    text.chars().skip(skip).collect()
}

/// The findings Strix recorded for a run (`vulnerabilities.json`), as written, at most 300 of them.
fn run_findings(run_dir: &FsPath) -> Vec<Value> {
    match read_json(&run_dir.join("vulnerabilities.json")) {
        Some(Value::Array(items)) => items.into_iter().filter(Value::is_object).take(300).collect(),
        _ => Vec::new(),
    }
}

/// Markdown reports Strix wrote under one run folder, newest first, each capped in size.
fn reports(run_dir: &FsPath) -> Vec<Value> {
    let mut found = Vec::new();
    let mut stack = vec![run_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "md") {
                if let Ok(text) = std::fs::read_to_string(&path) {
                    let name = path.strip_prefix(run_dir).unwrap_or(&path).display().to_string();
                    found.push((mtime_secs(&path), json!({ "name": name, "text": tail(&text, 60_000) })));
                }
            }
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().take(40).map(|(_, v)| v).collect()
}

pub fn scan_detail(dir: &FsPath, id: &str) -> Option<Value> {
    if !valid_id(id) || (job_for(dir, id).is_none() && !dir.join("runs").join(id).is_dir()) {
        return None;
    }
    let run_dir = dir.join("runs").join(id);
    let log = std::fs::read(run_dir.join("log.txt")).map(|b| String::from_utf8_lossy(&b).to_string()).unwrap_or_default();
    let mut entry = scan_entry(dir, id);
    entry["log"] = json!(tail(&log, 8000));
    // Strix names its own run folder; the runner records which one this scan produced.
    let strix_run = entry["status"]["strixRun"].as_str().filter(|n| valid_run_name(n)).map(str::to_string);
    entry["reports"] = json!(match &strix_run {
        Some(name) => reports(&dir.join("work").join("strix_runs").join(name)),
        None => Vec::new(),
    });
    // The structured record of the run, for the full export: every finding with all its fields (evidence,
    // proof of concept, exploitation detail, fix), the executive report, and the run's own summary.
    if let Some(name) = &strix_run {
        let folder = dir.join("work").join("strix_runs").join(name);
        entry["findings"] = json!(run_findings(&folder));
        entry["executiveReport"] = json!(std::fs::read_to_string(folder.join("penetration_test_report.md")).map(|t| tail(&t, 120_000)).unwrap_or_default());
        entry["run"] = read_json(&folder.join("run.json")).unwrap_or(Value::Null);
    }
    entry["managerRequests"] = json!(match strix_run_dir(dir, entry.get("status")) {
        Some(run) => manager_requests(&run),
        None => Vec::new(),
    });
    Some(entry)
}

/// Asks the runner to stop a running scan, or cancels one that has not started.
pub fn stop_scan(dir: &FsPath, id: &str) -> Result<(), String> {
    if !valid_id(id) {
        return Err("no such scan".to_string());
    }
    let run_dir = dir.join("runs").join(id);
    if run_dir.join("status.json").exists() {
        std::fs::write(dir.join("jobs").join(format!("{id}.cancel")), b"stop").map_err(|e| e.to_string())
    } else if dir.join("jobs").join(format!("{id}.json")).exists() {
        std::fs::create_dir_all(&run_dir).map_err(|e| e.to_string())?;
        write_json_atomic(&run_dir.join("status.json"), &json!({ "state": "stopped", "error": "cancelled before it started" }), false)
    } else {
        Err("no such scan".to_string())
    }
}

pub fn status_view(dir: &FsPath) -> Value {
    let runner = read_json(&dir.join("runner.json"));
    let up = runner
        .as_ref()
        .and_then(|r| r.get("at"))
        .and_then(Value::as_u64)
        .is_some_and(|at| now_secs().saturating_sub(at) <= HEARTBEAT_FRESH_SECS);
    json!({
        "enabled": true,
        "runnerUp": up,
        "version": runner.as_ref().and_then(|r| r.get("version")),
        "auth": runner.as_ref().and_then(|r| r.get("auth")),
        "viewer": runner.as_ref().and_then(|r| r.get("viewer")),
        "model": model_view(dir),
        "login": read_json(&dir.join("login.json")),
        "targets": read_json(&dir.join("targets.json")).unwrap_or_else(|| json!([])),
        "scans": list_scans(dir),
        "firewall": { "subnet": WEB_SUBNET, "command": firewall_command(), "testCommand": firewall_test_command() },
    })
}

// ---------------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------------

fn unavailable() -> Response {
    (StatusCode::OK, Json(json!({ "enabled": false, "error": "The Strix scanner is not set up on this server" }))).into_response()
}

fn bad(message: impl ToString) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": message.to_string() }))).into_response()
}

pub async fn status_handler(State(_state): State<Arc<AppState>>) -> Response {
    match data_dir() {
        Some(dir) => Json(status_view(&dir)).into_response(),
        None => unavailable(),
    }
}

pub async fn model_handler(State(_state): State<Arc<AppState>>, Json(body): Json<ModelBody>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    match save_model(&dir, &body) {
        Ok(()) => Json(model_view(&dir)).into_response(),
        Err(e) => bad(e),
    }
}

pub async fn login_handler(State(_state): State<Arc<AppState>>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    match std::fs::write(dir.join("login.request"), b"chatgpt") {
        Ok(()) => (StatusCode::ACCEPTED, Json(json!({ "started": true }))).into_response(),
        Err(e) => bad(e),
    }
}

pub async fn targets_handler(State(_state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    match save_targets(&dir, body.get("targets").unwrap_or(&Value::Null)) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => bad(e),
    }
}

pub async fn create_scan_handler(State(_state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    match create_scan(&dir, &body) {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "id": id }))).into_response(),
        Err(e) => bad(e),
    }
}

pub async fn list_scans_handler(State(_state): State<Arc<AppState>>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    Json(json!({ "scans": list_scans(&dir) })).into_response()
}

pub async fn scan_handler(State(_state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    match scan_detail(&dir, &id) {
        Some(detail) => Json(detail).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "no such scan" }))).into_response(),
    }
}

pub async fn stop_scan_handler(State(_state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    match stop_scan(&dir, &id) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => (StatusCode::NOT_FOUND, Json(json!({ "error": e }))).into_response(),
    }
}

pub async fn manager_ack_handler(State(_state): State<Arc<AppState>>, Path(id): Path<String>, Json(body): Json<Value>) -> Response {
    let Some(dir) = data_dir() else { return unavailable() };
    let finding = body.get("finding").and_then(Value::as_str).unwrap_or("");
    let project = body.get("project").and_then(Value::as_str).unwrap_or("").chars().take(120).collect::<String>();
    match ack_manager_request(&dir, &id, finding, &project) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => bad(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn body(route: &str, model: Option<&str>, base: Option<&str>, key: Option<&str>) -> ModelBody {
        ModelBody {
            route: route.into(),
            model: model.map(Into::into),
            base_url: base.map(Into::into),
            api_key: key.map(Into::into),
            chat_completions: None,
            input_cost_per_mtok: None,
            output_cost_per_mtok: None,
            cached_input_cost_per_mtok: None,
        }
    }

    #[test]
    fn prices_are_saved_for_the_runner_and_bad_ones_refused() {
        let d = dir();
        let mut b = body("custom", Some("m"), Some("https://ai.example/v1"), Some("k"));
        b.input_cost_per_mtok = Some(0.45);
        b.output_cost_per_mtok = Some(2.0);
        b.cached_input_cost_per_mtok = Some(0.0);
        save_model(d.path(), &b).unwrap();
        let config = read_json(&d.path().join("config.json")).unwrap();
        assert_eq!((config["inputCostPerMtok"].as_f64(), config["outputCostPerMtok"].as_f64(), config["cachedInputCostPerMtok"].as_f64()), (Some(0.45), Some(2.0), Some(0.0)));
        assert_eq!(model_view(d.path())["inputCostPerMtok"], json!(0.45));
        b.input_cost_per_mtok = Some(-1.0);
        assert!(save_model(d.path(), &b).is_err());
    }

    #[test]
    fn the_api_key_is_saved_but_never_returned_and_survives_a_model_edit() {
        let d = dir();
        save_model(d.path(), &body("custom", Some("m1"), Some("https://ai.example/v1"), Some("sk-secret"))).unwrap();
        let view = model_view(d.path()).to_string();
        assert!(!view.contains("sk-secret") && view.contains("\"hasKey\":true"), "{view}");
        // Editing the model with the key left blank keeps the saved key.
        save_model(d.path(), &body("custom", Some("m2"), Some("https://ai.example/v1"), None)).unwrap();
        let config = read_json(&d.path().join("config.json")).unwrap();
        assert_eq!((config["model"].as_str(), config["apiKey"].as_str()), (Some("m2"), Some("sk-secret")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(d.path().join("config.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn incomplete_models_are_refused() {
        let d = dir();
        assert!(save_model(d.path(), &body("anthropic", Some("m"), None, None)).is_err());
        assert!(save_model(d.path(), &body("custom", Some("m"), None, Some("k"))).is_err());
        assert!(save_model(d.path(), &body("custom", Some("m"), Some("ftp://x"), Some("k"))).is_err());
        assert!(save_model(d.path(), &body("nonsense", None, None, None)).is_err());
        assert!(save_model(d.path(), &body("chatgpt", None, None, None)).is_ok());
    }

    #[test]
    fn a_scan_needs_a_model_and_targets_and_lands_as_a_queued_job() {
        let d = dir();
        let scan = json!({ "targets": [{ "type": "code", "value": "/workspace/app" }], "mode": "quick", "budget": 3 });
        assert!(create_scan(d.path(), &scan).unwrap_err().contains("model"));
        save_model(d.path(), &body("chatgpt", None, None, None)).unwrap();
        assert!(create_scan(d.path(), &json!({ "targets": [] })).is_err());
        assert!(create_scan(d.path(), &json!({ "targets": [{ "type": "shell", "value": "x" }] })).is_err());
        let id = create_scan(d.path(), &scan).unwrap();
        assert!(valid_id(&id));
        let listed = list_scans(d.path());
        assert_eq!((listed.len(), listed[0]["state"].as_str()), (1, Some("queued")));
        assert_eq!(listed[0]["mode"], "quick");
        // Cancelling before the runner picks it up marks it stopped and the runner will skip it.
        stop_scan(d.path(), &id).unwrap();
        assert_eq!(list_scans(d.path())[0]["state"], "stopped");
    }

    #[test]
    fn a_finding_handed_over_from_the_dashboard_is_listed_then_marked_sent() {
        let d = dir();
        let id = "1700000000-abcd";
        let run = d.path().join("runs").join(id);
        std::fs::create_dir_all(&run).unwrap();
        std::fs::write(run.join("status.json"), r#"{"state":"done","strixRun":"site_1"}"#).unwrap();
        let manager = d.path().join("work").join("strix_runs").join("site_1").join("manager");
        std::fs::create_dir_all(&manager).unwrap();
        std::fs::write(manager.join("vuln-1.json"), r#"{"finding_id":"vuln-1","title":"SQLi","message":"fix it","requested_at":1.0,"status":"requested"}"#).unwrap();

        assert_eq!(scan_entry(d.path(), id)["managerPending"], 1);
        let detail = scan_detail(d.path(), id).unwrap();
        assert_eq!((detail["managerRequests"][0]["message"].as_str(), detail["managerRequests"][0]["status"].as_str()), (Some("fix it"), Some("requested")));

        let folder = d.path().join("work").join("strix_runs").join("site_1");
        std::fs::write(folder.join("vulnerabilities.json"), r#"[{"id":"vuln-1","title":"SQLi","evidence":"proof"},"junk"]"#).unwrap();
        std::fs::write(folder.join("penetration_test_report.md"), "# Executive").unwrap();
        let full = scan_detail(d.path(), id).unwrap();
        assert_eq!((full["findings"].as_array().map(Vec::len), full["findings"][0]["evidence"].as_str(), full["executiveReport"].as_str()), (Some(1), Some("proof"), Some("# Executive")));

        ack_manager_request(d.path(), id, "vuln-1", "Shop").unwrap();
        assert_eq!(scan_entry(d.path(), id)["managerPending"], 0);
        let after = scan_detail(d.path(), id).unwrap();
        assert_eq!((after["managerRequests"][0]["status"].as_str(), after["managerRequests"][0]["project"].as_str()), (Some("sent"), Some("Shop")));

        // Nothing handed over under that name, or a name that climbs out of the folder.
        assert!(ack_manager_request(d.path(), id, "other", "Shop").is_err());
        assert!(ack_manager_request(d.path(), id, "../x", "Shop").is_err());
    }

    #[test]
    fn a_stopped_scan_resumes_into_the_same_run_with_new_caps() {
        let d = dir();
        save_model(d.path(), &body("custom", Some("m"), Some("https://ai.example/v1"), Some("k"))).unwrap();
        let first = create_scan(d.path(), &json!({ "targets": [{"type":"url","value":"https://example.com"}], "mode": "quick", "budget": 5, "minutes": 60, "confirmedOwner": true })).unwrap();
        let run = d.path().join("runs").join(&first);
        std::fs::create_dir_all(&run).unwrap();
        // Still running: not resumable.
        std::fs::write(run.join("status.json"), r#"{"state":"running","strixRun":"site_4511"}"#).unwrap();
        assert!(create_scan(d.path(), &json!({ "resumeOf": first })).is_err());
        std::fs::write(run.join("status.json"), r#"{"state":"stopped","strixRun":"site_4511"}"#).unwrap();
        let again = create_scan(d.path(), &json!({ "resumeOf": first, "budget": 20, "minutes": 120 })).unwrap();
        let job = read_json(&d.path().join("jobs").join(format!("{again}.json"))).unwrap();
        assert_eq!((job["resume"].as_str(), job["budget"].as_i64(), job["minutes"].as_i64(), job["confirmedOwner"].as_bool()), (Some("site_4511"), Some(20), Some(120), Some(true)));
        assert_eq!(job["targets"][0]["value"], "https://example.com");
        // No Strix run recorded: nothing to resume.
        std::fs::write(run.join("status.json"), r#"{"state":"failed"}"#).unwrap();
        assert!(create_scan(d.path(), &json!({ "resumeOf": first })).is_err());
        assert!(create_scan(d.path(), &json!({ "resumeOf": "../x" })).is_err());
    }

    #[test]
    fn scan_ids_cannot_escape_the_data_folder() {
        let d = dir();
        for bad in ["../etc", "a/b", "", "a b", "..", "x.json"] {
            assert!(!valid_id(bad), "{bad}");
            assert!(scan_detail(d.path(), bad).is_none());
            assert!(stop_scan(d.path(), bad).is_err());
        }
    }

    #[test]
    fn detail_reads_log_and_reports_and_status_reports_the_runner() {
        let d = dir();
        let run = d.path().join("runs").join("100-abc");
        let strix_run = d.path().join("work").join("strix_runs").join("prop-com_4511");
        std::fs::create_dir_all(&run).unwrap();
        std::fs::create_dir_all(&strix_run).unwrap();
        std::fs::write(run.join("status.json"), r#"{"state":"done","foundIssues":true,"strixRun":"prop-com_4511"}"#).unwrap();
        std::fs::write(run.join("log.txt"), "scanning\nfound 1 issue").unwrap();
        std::fs::write(strix_run.join("report.md"), "# SQL injection").unwrap();
        let detail = scan_detail(d.path(), "100-abc").unwrap();
        assert_eq!(detail["state"], "done");
        assert!(detail["log"].as_str().unwrap().contains("found 1 issue"));
        assert_eq!(detail["reports"][0]["text"], "# SQL injection");

        assert_eq!(status_view(d.path())["runnerUp"], false);
        write_json_atomic(&d.path().join("runner.json"), &json!({ "ready": true, "at": now_secs(), "version": "1.8.1", "viewer": "/?token=t" }), false).unwrap();
        let status = status_view(d.path());
        assert_eq!((status["runnerUp"].clone(), status["version"].clone()), (json!(true), json!("1.8.1")));
        assert_eq!(status["viewer"], "/?token=t");
        assert!(status["firewall"]["command"].as_str().unwrap().contains("172.31.77.0/24"));
    }

    #[test]
    fn workspace_paths_become_host_paths() {
        assert_eq!(host_path("/workspace/app", Some("/srv/repos")), "/srv/repos/app");
        assert_eq!(host_path("/workspace", Some("/srv/repos/")), "/srv/repos");
        assert_eq!(host_path("/workspaces/app", Some("/srv/repos")), "/workspaces/app");
        assert_eq!(host_path("/workspace/app", None), "/workspace/app");
        assert_eq!(host_path("/elsewhere", Some("/srv/repos")), "/elsewhere");
    }

    #[test]
    fn targets_are_validated_and_saved() {
        let d = dir();
        save_targets(d.path(), &json!([{ "type": "url", "value": "https://example.com", "label": "Site" }])).unwrap();
        assert_eq!(status_view(d.path())["targets"][0]["label"], "Site");
        assert!(save_targets(d.path(), &json!([{ "type": "x", "value": "y" }])).is_err());
        assert!(save_targets(d.path(), &json!("nope")).is_err());
    }
}

#[cfg(test)]
mod stage_tests {
    use super::*;

    #[test]
    fn copies_a_target_outside_the_workspace_and_skips_heavy_folders() {
        let base = std::env::temp_dir().join(format!("strix-stage-{}", uuid::Uuid::new_v4().simple()));
        let ws = base.join("workspace");
        let repo = base.join("home/Projects/p/Repos/o/app");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::create_dir_all(repo.join("node_modules/x")).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(repo.join("src/a.txt"), "hi").unwrap();
        std::fs::write(repo.join("node_modules/x/b.txt"), "no").unwrap();
        let out = stage_code_target_in(repo.to_str().unwrap(), &ws).unwrap();
        assert!(out.starts_with("/workspace/.strix-scans/"));
        let copy = ws.join(out.trim_start_matches("/workspace/"));
        assert!(copy.join("src/a.txt").is_file());
        assert!(!copy.join("node_modules").exists());
        assert!(!copy.join(".git").exists());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn a_git_checkout_copies_only_what_git_shows() {
        let base = std::env::temp_dir().join(format!("strix-stage-{}", uuid::Uuid::new_v4().simple()));
        let ws = base.join("workspace");
        let repo = base.join("home/app");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(repo.join("big-cache")).unwrap();
        std::fs::write(repo.join(".gitignore"), "big-cache/\n").unwrap();
        std::fs::write(repo.join("keep.txt"), "hi").unwrap();
        std::fs::write(repo.join("big-cache/x.bin"), "no").unwrap();
        let ok = std::process::Command::new("git").arg("-C").arg(&repo).args(["init", "-q"]).status().map(|s| s.success()).unwrap_or(false);
        if !ok {
            return;
        }
        let out = stage_code_target_in(repo.to_str().unwrap(), &ws).unwrap();
        let copy = ws.join(out.trim_start_matches("/workspace/"));
        assert!(copy.join("keep.txt").is_file());
        assert!(!copy.join("big-cache").exists());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn leaves_workspace_and_missing_targets_alone() {
        let ws = std::env::temp_dir();
        assert_eq!(stage_code_target_in("/workspace/app", &ws).unwrap(), "/workspace/app");
        assert_eq!(stage_code_target_in("/nope/missing", &ws).unwrap(), "/nope/missing");
    }
}
