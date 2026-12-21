//! Plain chats: a manager tab that is just Claude Code in the project's checkout.
//!
//! A plain chat gets none of what a manager gets: no briefing as system prompt, no project snapshot in
//! each turn, none of the manager framing around the request, and no tool guard. It is the agent exactly as
//! it runs in a terminal, still in one resumed session. Handing the tab over to run on its own
//! ([`clear`]) turns all of that on from the next turn, on the same conversation.
//!
//! A plain chat is a file, `<TendrilHome>/chat/plain/<session>.json`, holding the directory it works in.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct Marker {
    directory: String,
}

fn path(home: &Path, session_id: &str) -> PathBuf {
    let safe: String = session_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    home.join("chat").join("plain").join(format!("{safe}.json"))
}

/// Makes `session_id` a plain chat that works in `directory`.
pub fn set(home: &Path, session_id: &str, directory: &Path) -> std::io::Result<()> {
    let p = path(home, session_id);
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let marker = Marker { directory: directory.to_string_lossy().into_owned() };
    std::fs::write(p, serde_json::to_vec(&marker).unwrap_or_default())
}

/// The directory a plain chat works in, or `None` when `session_id` is not one.
pub fn directory(home: &Path, session_id: &str) -> Option<PathBuf> {
    let bytes = std::fs::read(path(home, session_id)).ok()?;
    serde_json::from_slice::<Marker>(&bytes).ok().map(|m| PathBuf::from(m.directory))
}

/// Ends the plain chat: from the next turn it is briefed as a manager.
pub fn clear(home: &Path, session_id: &str) {
    let _ = std::fs::remove_file(path(home, session_id));
}

/// The prompt for a plain turn: the request as typed, with earlier messages ahead of it only when the
/// agent session is being opened afresh (so a session that was retired still knows where things stood).
pub fn prompt(replayed: &[crate::chat::models::ChatMessage], request: &str) -> String {
    let earlier: Vec<_> = replayed.iter().filter(|m| m.role != "system" && !m.content.trim().is_empty()).collect();
    if earlier.is_empty() {
        return request.to_string();
    }
    let mut out = String::from("Earlier in this conversation:\n\n");
    for m in earlier {
        let who = if m.role.eq_ignore_ascii_case("user") { "Me" } else { "You" };
        out.push_str(&format!("{who}: {}\n\n", m.content));
    }
    out.push_str("---\n\n");
    out.push_str(request);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_plain_until_cleared() {
        let home = std::env::temp_dir().join(format!("tendril-plain-{}", uuid::Uuid::new_v4().simple()));
        assert!(directory(&home, "manager-shop--tab-ab12").is_none());
        set(&home, "manager-shop--tab-ab12", Path::new("/work/shop")).unwrap();
        assert_eq!(directory(&home, "manager-shop--tab-ab12"), Some(PathBuf::from("/work/shop")));
        assert!(directory(&home, "manager-shop").is_none());
        clear(&home, "manager-shop--tab-ab12");
        assert!(directory(&home, "manager-shop--tab-ab12").is_none());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn the_prompt_is_the_request_alone_unless_earlier_messages_are_replayed() {
        assert_eq!(prompt(&[], "fix the login bug"), "fix the login bug");
    }
}
