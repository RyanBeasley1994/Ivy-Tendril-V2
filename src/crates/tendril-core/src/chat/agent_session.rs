//! The one Claude Code session a project's manager lives in.
//!
//! A chat turn is normally a fresh agent that is handed the conversation so far, so every turn costs
//! more than the one before and nothing is ever cached. A manager's session lasts as long as its
//! project and is woken by the daemon many times a day, which makes that the most expensive way to run
//! it. Instead its first turn opens a Claude Code session, and every turn after that resumes it with
//! only what is new: Claude Code keeps the conversation, caches it, and compacts it when it grows.
//!
//! This file remembers which session that is. Deleting the manager's chat (the app's `/clear`) forgets
//! it, so the next turn opens a new one.
//!
//! **A session does not live forever.** Claude Code only compacts near the model's own context limit,
//! and every tool call in a turn re-reads the whole context, so a manager woken all day ends up paying
//! for hundreds of thousands of tokens per call. Once a turn's context passes [`MAX_CONTEXT_TOKENS`]
//! the session is forgotten and the next turn opens a fresh one: briefing, the project's snapshot, the
//! Goals memory and the latest messages, which is everything a manager is told to rely on anyway.
//!
//! **Compacting.** Before it is forgotten, the manager gets one last turn in that session to write a
//! handover ([`compaction_prompt`]): open work, decisions, promises. It is kept ([`save_handover`]) and
//! opens the next fresh session's state ([`handover_section`]), then dropped once that session has run.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    /// Claude Code's own session id.
    pub id: String,
    /// Where it was opened. Claude Code files a session under the directory it started in, so it can
    /// only be resumed from there.
    pub directory: String,
    /// A fingerprint of the briefing the session was opened with. Claude gets its briefing as a system
    /// prompt on every turn; Codex has no such flag, so its briefing lives inside the thread, and a
    /// changed briefing means opening a new thread. `None` for sessions saved before this existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub briefing: Option<u64>,
}

/// A stable fingerprint of a briefing (FNV-1a), to tell whether it has changed since a session opened.
pub fn briefing_key(text: &str) -> u64 {
    text.bytes().fold(0xcbf29ce484222325, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3))
}

fn path(tendril_home: &Path) -> PathBuf {
    tendril_home.join("manager-agent-sessions.json")
}

fn read(tendril_home: &Path) -> HashMap<String, AgentSession> {
    std::fs::read_to_string(path(tendril_home))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write(tendril_home: &Path, all: &HashMap<String, AgentSession>) {
    let _ = std::fs::write(path(tendril_home), serde_json::to_vec_pretty(all).unwrap_or_default());
}

/// Whether a chat session is a manager task's worker. A worker the manager sends back lives in one
/// agent session too, so the second round resumes what the first one already read instead of starting
/// cold and reading the same files again.
pub fn is_task_worker(tendril_home: &Path, chat_session: &str) -> bool {
    std::fs::read_to_string(tendril_home.join("manager-tasks.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v["tasks"].as_array().map(|tasks| tasks.iter().any(|t| t["sessionId"].as_str() == Some(chat_session))))
        .unwrap_or(false)
}

/// The agent session a chat session is living in, if it has one.
pub fn get(tendril_home: &Path, chat_session: &str) -> Option<AgentSession> {
    read(tendril_home).remove(chat_session)
}

pub fn set(tendril_home: &Path, chat_session: &str, session: AgentSession) {
    let mut all = read(tendril_home);
    if all.get(chat_session) != Some(&session) {
        all.insert(chat_session.to_string(), session);
        write(tendril_home, &all);
    }
}

/// Forgets a chat session's agent session, so its next turn opens a new one.
pub fn forget(tendril_home: &Path, chat_session: &str) {
    let mut all = read(tendril_home);
    if all.remove(chat_session).is_some() {
        write(tendril_home, &all);
    }
}

/// What starts the turn that asks a manager for its handover. Recognised by this prefix, so the turn
/// can be told from an ordinary one without a new kind of message.
pub const COMPACT_MARKER: &str = "[Forge context handover]";

/// Longest handover kept: it is read at the start of every fresh session until one opens successfully.
const MAX_HANDOVER_CHARS: usize = 6000;

/// The request a manager gets when its context has outgrown [`MAX_CONTEXT_TOKENS`]: one last turn, in
/// the session that holds everything, to write down what a fresh session must know.
pub fn compaction_prompt() -> String {
    format!(
        "{COMPACT_MARKER} This conversation has grown too long and restarts with a fresh context after this reply. \
Do not use tools and do not act on anything. Write a handover for yourself, as plain text, under 600 words:\n\
1. What you were asked to do and where it stands.\n\
2. Decisions made, and why.\n\
3. Work in flight (missions, workers, pull requests, things you are waiting on), with ids.\n\
4. What you promised, or must check back on.\n\
5. Anything the operator said that must still be respected.\n\
Leave out what the Goals memory and the project snapshot already hold."
    )
}

/// Whether a prompt is the handover request.
pub fn is_compaction_prompt(prompt: &str) -> bool {
    prompt.trim_start().starts_with(COMPACT_MARKER)
}

fn handover_path(tendril_home: &Path) -> PathBuf {
    tendril_home.join("manager-handovers.json")
}

fn read_handovers(tendril_home: &Path) -> HashMap<String, String> {
    std::fs::read_to_string(handover_path(tendril_home))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Keeps what a manager wrote for its next session. An empty reply keeps nothing.
pub fn save_handover(tendril_home: &Path, chat_session: &str, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let mut all = read_handovers(tendril_home);
    let kept: String = text.chars().take(MAX_HANDOVER_CHARS).collect();
    all.insert(chat_session.to_string(), kept);
    let _ = std::fs::write(handover_path(tendril_home), serde_json::to_vec_pretty(&all).unwrap_or_default());
}

/// The handover waiting for a chat session's next fresh session, if there is one.
pub fn handover(tendril_home: &Path, chat_session: &str) -> Option<String> {
    read_handovers(tendril_home).remove(chat_session).filter(|t| !t.trim().is_empty())
}

/// Drops a handover once the session it was for has opened.
pub fn clear_handover(tendril_home: &Path, chat_session: &str) {
    let mut all = read_handovers(tendril_home);
    if all.remove(chat_session).is_some() {
        let _ = std::fs::write(handover_path(tendril_home), serde_json::to_vec_pretty(&all).unwrap_or_default());
    }
}

/// The handover as the section a fresh session's prompt opens its state with.
pub fn handover_section(text: &str) -> String {
    format!(
        "# Handover from your previous session\nYour earlier context was compacted. This is what you wrote for yourself \
then. It can be a little out of date, so check the project snapshot and the Goals memory before acting on it.\n\n{}\n\n---\n\n",
        text.trim()
    )
}

/// How large a manager's resumed context may grow before its next turn starts a fresh session.
pub const MAX_CONTEXT_TOKENS: u64 = 120_000;

/// The context one model request carried, from a Claude Code `assistant` stream line's usage: input,
/// cache reads and cache writes together are what the model read for that call.
pub fn context_tokens_in(raw_line: &str) -> Option<u64> {
    if raw_line.contains("\"turn.completed\"") {
        // Codex: `input_tokens` is what the turn's last request read, cached part included.
        let value: serde_json::Value = serde_json::from_str(raw_line.trim()).ok()?;
        return value["usage"]["input_tokens"].as_u64();
    }
    if !raw_line.contains("\"usage\"") || !raw_line.contains("\"assistant\"") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(raw_line.trim()).ok()?;
    if value["type"].as_str() != Some("assistant") {
        return None;
    }
    let usage = &value["message"]["usage"];
    let total = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
        .iter()
        .map(|k| usage[*k].as_u64().unwrap_or(0))
        .sum::<u64>();
    (total > 0).then_some(total)
}

/// The session id Claude Code reports on a line of its stream, when the line carries one. Read every
/// turn rather than assumed, because a resumed session is not guaranteed to keep the id it was resumed by.
pub fn session_id_in(raw_line: &str) -> Option<String> {
    if raw_line.contains("\"thread.started\"") {
        // Codex names its session a thread.
        let value: serde_json::Value = serde_json::from_str(raw_line.trim()).ok()?;
        return value["thread_id"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    }
    if !raw_line.contains("\"session_id\"") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(raw_line.trim()).ok()?;
    if !matches!(value["type"].as_str(), Some("system") | Some("result")) {
        return None;
    }
    value["session_id"].as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

#[cfg(test)]
mod tests {
    #[test]
    fn codex_threads_are_read_like_claude_sessions() {
        assert_eq!(super::session_id_in(r#"{"type":"thread.started","thread_id":"t-1"}"#).as_deref(), Some("t-1"));
        assert_eq!(
            super::context_tokens_in(r#"{"type":"turn.completed","usage":{"input_tokens":900,"cached_input_tokens":128,"output_tokens":47}}"#),
            Some(900)
        );
        assert_ne!(super::briefing_key("a"), super::briefing_key("b"));
    }

    #[test]
    fn the_handover_request_is_recognised_and_asks_for_no_action() {
        let prompt = super::compaction_prompt();
        assert!(super::is_compaction_prompt(&prompt));
        assert!(super::is_compaction_prompt(&format!("  {prompt}")));
        assert!(!super::is_compaction_prompt("Please check the deploy."));
        assert!(prompt.contains("Do not use tools"));
    }

    #[test]
    fn a_handover_waits_for_the_next_session_and_goes_once_it_has_opened() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(super::handover(home.path(), "manager-acme"), None);
        super::save_handover(home.path(), "manager-acme", "   ");
        assert_eq!(super::handover(home.path(), "manager-acme"), None);
        super::save_handover(home.path(), "manager-acme", "  Waiting on PR 12.  ");
        super::save_handover(home.path(), "manager-other", "Other project.");
        assert_eq!(super::handover(home.path(), "manager-acme").as_deref(), Some("Waiting on PR 12."));
        super::clear_handover(home.path(), "manager-acme");
        assert_eq!(super::handover(home.path(), "manager-acme"), None);
        assert_eq!(super::handover(home.path(), "manager-other").as_deref(), Some("Other project."));
        let section = super::handover_section("Waiting on PR 12.");
        assert!(section.starts_with("# Handover from your previous session"));
        assert!(section.contains("Waiting on PR 12."));
    }

    #[test]
    fn a_long_handover_is_cut_to_the_cap() {
        let home = tempfile::tempdir().unwrap();
        super::save_handover(home.path(), "manager-acme", &"x".repeat(20_000));
        assert_eq!(super::handover(home.path(), "manager-acme").unwrap().chars().count(), 6000);
    }

    #[test]
    fn a_session_is_a_task_worker_only_when_a_task_names_it() {
        let home = tempfile::tempdir().unwrap();
        assert!(!super::is_task_worker(home.path(), "s1"));
        std::fs::write(home.path().join("manager-tasks.json"), r#"{"tasks":[{"id":"a","sessionId":"s1"}]}"#).unwrap();
        assert!(super::is_task_worker(home.path(), "s1"));
        assert!(!super::is_task_worker(home.path(), "s2"));
    }

    use super::*;

    #[test]
    fn a_session_is_remembered_until_it_is_forgotten() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(get(home.path(), "manager-acme"), None);
        let s = AgentSession { id: "abc".into(), directory: "/home".into(), briefing: None };
        set(home.path(), "manager-acme", s.clone());
        set(home.path(), "manager-other", AgentSession { id: "xyz".into(), directory: "/home".into(), briefing: None });
        assert_eq!(get(home.path(), "manager-acme"), Some(s));
        forget(home.path(), "manager-acme");
        assert_eq!(get(home.path(), "manager-acme"), None);
        assert!(get(home.path(), "manager-other").is_some(), "another manager's is untouched");
    }

    #[test]
    fn the_session_id_is_read_off_claudes_own_events_only() {
        assert_eq!(session_id_in(r#"{"type":"system","subtype":"init","session_id":"s-1"}"#).as_deref(), Some("s-1"));
        assert_eq!(session_id_in(r#"{"type":"result","subtype":"success","session_id":"s-2"}"#).as_deref(), Some("s-2"));
        // Text an agent wrote that happens to mention one is not it.
        assert_eq!(session_id_in(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"\"session_id\": \"x\""}]}}"#), None);
        assert_eq!(session_id_in("not json \"session_id\""), None);
        assert_eq!(session_id_in(r#"{"type":"result"}"#), None);
    }

    #[test]
    fn the_context_of_a_request_is_read_from_its_usage() {
        let line = r#"{"type":"assistant","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":90000,"cache_creation_input_tokens":3000,"output_tokens":400}}}"#;
        assert_eq!(context_tokens_in(line), Some(93_012));
        assert_eq!(context_tokens_in(r#"{"type":"result","usage":{"input_tokens":5}}"#), None);
        assert_eq!(context_tokens_in(r#"{"type":"assistant","message":{"content":[]}}"#), None);
    }
}
