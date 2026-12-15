//! The models the installed Codex CLI itself offers.
//!
//! The Codex counterpart of [`super::claude_models`]: [`super::catalog`]'s `CODEX_MODELS` is declared
//! by hand and goes stale whenever OpenAI ships or retires a model. `codex app-server` answers
//! `model/list` with every model the signed-in account is shown, each with its name, its effort levels
//! and which one is the default. It sends no prompt, so asking costs nothing but a process start.
//!
//! Unlike Claude's, this list *replaces* the declared one: it is complete, and a declared model it
//! leaves out is one Codex has retired or hidden. A CLI that is missing, signed out or too old to
//! answer leaves the declared list as it is.

use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use super::catalog::{effort_options, AgentOption, ModelOption};

/// How long one answer is trusted. New models arrive on a CLI update, not mid-session.
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);
/// Retry sooner after a failure, so a CLI installed or signed in later is picked up.
const FAILURE_TTL: Duration = Duration::from_secs(2 * 60);
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const LIST_REQUEST_ID: u64 = 2;

/// One entry of `model/list`'s `data`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexModel {
    /// What `--model` takes.
    pub model: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub supported_reasoning_efforts: Vec<CodexEffort>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexEffort {
    pub reasoning_effort: String,
}

static CACHE: Mutex<Option<(Instant, Option<Vec<CodexModel>>)>> = Mutex::new(None);

/// The CLI's models, from cache when fresh. `None` when the CLI could not be asked.
pub async fn codex_models() -> Option<Vec<CodexModel>> {
    // Serialize refreshes per CLI. Synchronous readers can still use the previous snapshot.
    static REFRESH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _refresh = REFRESH.lock().await;
    if let Some((at, cached)) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let ttl = if cached.is_some() { CACHE_TTL } else { FAILURE_TTL };
        if at.elapsed() < ttl {
            return cached.clone();
        }
    }
    let fresh = probe(&resolve_codex_binary()).await;
    if fresh.is_none() {
        tracing::debug!("could not read Codex's model list; keeping the declared catalogue");
    }
    *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), fresh.clone()));
    fresh
}

/// Whether the CLI's last answer lists `effort` for `model`. Never starts the CLI, so a launch can ask;
/// `false` when the CLI has not answered yet.
pub fn cli_lists_effort(model: &str, effort: &str) -> bool {
    let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let Some((_, Some(models))) = cache.as_ref() else {
        return false;
    };
    lists_effort(models, model, effort)
}

fn lists_effort(models: &[CodexModel], model: &str, effort: &str) -> bool {
    models
        .iter()
        .filter(|m| m.model == model)
        .flat_map(|m| &m.supported_reasoning_efforts)
        .any(|e| e.reasoning_effort == effort)
}

/// `codex` on `PATH`, else where its installers put it: a GUI- or launchd-started daemon often has
/// neither on its `PATH`.
fn resolve_codex_binary() -> String {
    if let Some(found) = super::providers::find_on_path("codex") {
        return found.to_string_lossy().to_string();
    }
    let file = if cfg!(windows) { "codex.exe" } else { "codex" };
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default();
    [
        Path::new(&home).join(".local").join("bin").join(file),
        Path::new("/opt/homebrew/bin").join(file),
        Path::new("/usr/local/bin").join(file),
    ]
    .into_iter()
    .find(|p| p.is_file())
    .map(|p| p.to_string_lossy().to_string())
    .unwrap_or_else(|| "codex".to_string())
}

/// Starts `codex app-server`, does its handshake, and reads until the `model/list` response.
async fn probe(binary: &str) -> Option<Vec<CodexModel>> {
    let mut child = tokio::process::Command::new(binary)
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let requests = [
        serde_json::json!({"id": 1, "method": "initialize", "params": {"clientInfo": {
            "name": "tendril", "title": "Tendril", "version": env!("CARGO_PKG_VERSION")}}}),
        serde_json::json!({"method": "initialized"}),
        serde_json::json!({"id": LIST_REQUEST_ID, "method": "model/list", "params": {"limit": 200}}),
    ];
    for request in requests {
        stdin.write_all(format!("{request}\n").as_bytes()).await.ok()?;
    }
    stdin.flush().await.ok()?;

    let read = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(models) = parse_list_response(&line) {
                return models;
            }
        }
        None
    };
    let models = tokio::time::timeout(PROBE_TIMEOUT, read).await.ok().flatten();
    drop(stdin);
    let _ = child.kill().await;
    models.filter(|m| !m.is_empty())
}

/// `None` for any line that is not the `model/list` response; `Some(None)` when that response is an
/// error or unreadable, so the caller stops waiting.
fn parse_list_response(line: &str) -> Option<Option<Vec<CodexModel>>> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    // A request *from* the server may reuse the id, and carries a `method`.
    if value["id"] != LIST_REQUEST_ID || value.get("method").is_some() {
        return None;
    }
    Some(serde_json::from_value(value["result"]["data"].clone()).ok())
}

/// Replaces the Codex row's models with the CLI's, in the CLI's order with its default first. Call it
/// before [`super::catalog::apply_codex_local_config`], whose local model goes on top.
pub fn apply_codex_cli_models(agents: &mut [AgentOption], models: &[CodexModel]) {
    let Some(codex) = agents.iter_mut().find(|a| a.id == "codex") else {
        return;
    };
    let mut visible: Vec<&CodexModel> = models.iter().filter(|m| !m.hidden).collect();
    visible.sort_by_key(|m| !m.is_default);
    let Some(first) = visible.first() else {
        return;
    };
    codex.default_model = first.model.clone();
    codex.models = visible
        .iter()
        .map(|m| {
            let levels: Vec<&str> =
                m.supported_reasoning_efforts.iter().map(|e| e.reasoning_effort.as_str()).collect();
            let name = m.display_name.trim();
            ModelOption {
                id: m.model.clone(),
                display_name: if name.is_empty() { m.model.clone() } else { name.to_string() },
                efforts: effort_options(&levels),
            }
        })
        .collect();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::catalog::all_agents;

    const RESPONSE: &str = r#"{"id":2,"result":{"data":[
        {"id":"gpt-6.2-sol","model":"gpt-6.2-sol","displayName":"GPT-6.2-Sol","hidden":false,"isDefault":false,"supportedReasoningEfforts":[{"reasoningEffort":"low","description":"x"},{"reasoningEffort":"max","description":"x"}]},
        {"id":"gpt-6.3-astra","model":"gpt-6.3-astra","displayName":"GPT-6.3-Astra","hidden":false,"isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"low","description":"x"},{"reasoningEffort":"ultra","description":"x"}]},
        {"id":"gpt-reserve","model":"gpt-reserve","displayName":"Reserve","hidden":true,"isDefault":false}
    ],"nextCursor":null}}"#;

    fn models() -> Vec<CodexModel> {
        parse_list_response(&RESPONSE.replace('\n', "")).unwrap().unwrap()
    }

    #[test]
    fn only_the_list_response_is_read() {
        assert!(parse_list_response(r#"{"id":1,"result":{"userAgent":"x"}}"#).is_none());
        assert!(parse_list_response(r#"{"method":"thread/started","params":{}}"#).is_none());
        assert!(parse_list_response(r#"{"id":2,"method":"ask","params":{}}"#).is_none());
        assert_eq!(parse_list_response(r#"{"id":2,"error":{"code":-32601}}"#), Some(None));
        assert_eq!(models().len(), 3);
    }

    #[test]
    fn the_cli_list_replaces_the_declared_one() {
        let mut agents = all_agents();
        apply_codex_cli_models(&mut agents, &models());
        let codex = agents.iter().find(|a| a.id == "codex").unwrap();
        let ids: Vec<&str> = codex.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["gpt-6.3-astra", "gpt-6.2-sol"], "default first, hidden and declared rows gone");
        assert_eq!(codex.default_model, "gpt-6.3-astra");
        let efforts: Vec<&str> = codex.models[0].efforts.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(efforts, ["default", "low", "ultra"]);
    }

    #[test]
    fn an_empty_answer_keeps_the_declared_list() {
        let mut agents = all_agents();
        apply_codex_cli_models(&mut agents, &[]);
        assert_eq!(agents, all_agents());
    }

    #[test]
    fn an_effort_belongs_to_the_model_that_lists_it() {
        let models = models();
        assert!(lists_effort(&models, "gpt-6.3-astra", "ultra"));
        assert!(!lists_effort(&models, "gpt-6.2-sol", "ultra"));
        assert!(!lists_effort(&models, "gpt-5.5", "max"));
    }

    /// Asks the real CLI. Opt-in: needs `codex` installed and signed in.
    #[tokio::test]
    #[ignore]
    async fn probes_the_installed_cli() {
        let models = codex_models().await.expect("the installed codex answered model/list");
        println!("{:?}", models.iter().map(|m| &m.model).collect::<Vec<_>>());
        assert!(models.iter().any(|m| m.is_default));
    }
}
