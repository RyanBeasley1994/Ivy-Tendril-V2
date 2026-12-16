//! Compact worker checklists and usage for the project view. No transcripts leave the server.
use super::{read, Task};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use tendril_core::chat::{manager_brief, storage};

pub(super) fn checklist(home: &Path, task: &Task) -> PathBuf {
    tendril_core::config::get_project_root_dir(home, &task.project)
        .join("TaskEvidence")
        .join(&task.id)
        .join("todos.md")
}

fn todos(text: &str) -> Vec<Value> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let (done, title) = if let Some(t) = line.strip_prefix("- [ ] ") {
                (false, t)
            } else {
                (
                    true,
                    line.strip_prefix("- [x] ")
                        .or_else(|| line.strip_prefix("- [X] "))?,
                )
            };
            let title: String = title.trim().chars().take(100).collect();
            (!title.is_empty()).then(|| json!({"title": title,"done":done}))
        })
        .take(12)
        .collect()
}

fn read_todos(path: &Path) -> Vec<Value> {
    use std::io::Read;
    let mut text = String::new();
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() <= 4096)
        && std::fs::File::open(path)
            .and_then(|f| f.take(4096).read_to_string(&mut text))
            .is_ok()
    {
        return todos(&text);
    }
    Vec::new()
}

#[derive(Debug, Default, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub(super) struct Usage {
    tokens: u64,
    cost: f64,
    estimated: bool,
    unpriced: bool,
}

impl Usage {
    pub(super) fn add(&mut self, other: Self) {
        self.tokens = self.tokens.saturating_add(other.tokens);
        self.cost += other.cost;
        self.estimated |= other.estimated;
        self.unpriced |= other.unpriced;
    }

    fn record(&mut self, stream: &str) {
        // The normalizer emits a final result per turn. Ignore any tool payloads.
        for line in stream
            .lines()
            .rev()
            .filter(|line| line.contains("\"usage\""))
        {
            let Ok(frame) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if frame["kind"] != "result" || !frame["usage"].is_object() {
                continue;
            }
            let usage = &frame["usage"];
            for key in [
                "input_tokens",
                "output_tokens",
                "cache_read_tokens",
                "cache_write_tokens",
            ] {
                self.tokens = self.tokens.saturating_add(usage[key].as_u64().unwrap_or(0));
            }
            if let Some(cost) = usage["cost_usd"].as_f64().filter(|c| *c >= 0.) {
                self.cost += cost;
                self.estimated |= usage["cost_source"] == "estimated";
            } else {
                self.unpriced = true;
            }
            break;
        }
    }
}

pub(super) fn usage(home: &Path, id: &str) -> Usage {
    type Cache = Mutex<HashMap<PathBuf, (SystemTime, u64, Usage)>>;
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Usage::default();
    }
    let path = storage::get_chats_dir(home).join(format!("{id}.json"));
    let Ok(meta) = path.metadata() else {
        return Usage::default();
    };
    let Ok(modified) = meta.modified() else {
        return Usage::default();
    };
    if let Some((at, len, value)) = cache.lock().unwrap().get(&path) {
        if *at == modified && *len == meta.len() {
            return *value;
        }
    }
    let Ok(session) = storage::load_session(home, id) else {
        return Usage::default();
    };
    let mut total = Usage::default();
    for message in session.messages {
        if message.role == "assistant" {
            if let Some(raw) = message.raw_stream {
                total.record(&raw);
            }
        }
    }
    let mut cache = cache.lock().unwrap();
    if cache.len() >= 1024 {
        cache.clear();
    }
    cache.insert(path, (modified, meta.len(), total));
    total
}

pub fn snapshot(home: &Path, project: &str) -> Value {
    let mut ids = HashSet::from([manager_brief::manager_session_id(project)]);
    ids.extend(
        crate::manager_tabs::list(home, project)
            .into_iter()
            .map(|tab| tab.session_id),
    );
    let file = read(home);
    let mut total = file.archived_usage.get(&project.to_ascii_lowercase()).copied().unwrap_or_default();
    for id in &ids {
        total.add(usage(home, id));
    }
    let mut rows = Vec::new();
    for task in file.tasks.into_iter().filter(|t| t.project.eq_ignore_ascii_case(project)) {
        let mut row = json!(task);
        row["todos"] = json!(read_todos(&checklist(home, &task)));
        if ids.insert(task.session_id.clone()) {
            let worker = usage(home, &task.session_id);
            total.add(worker);
            row["usage"] = json!(worker);
        }
        rows.push(row);
    }
    json!({"tasks": rows, "usage": total})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_markdown_checkboxes_become_steps() {
        let rows = todos("intro\n- [x] Check login\n- [ ] Add a regression test\n- [ ]  ");
        assert_eq!(
            rows,
            vec![
                json!({"title":"Check login","done":true}),
                json!({"title":"Add a regression test","done":false})
            ]
        );
    }

    #[test]
    fn usage_counts_final_results_once_and_ignores_tool_content() {
        let mut u = Usage::default();
        u.record(r#"{"kind":"tool_result","usage":{"cost_usd":90}}
{"kind":"result","usage":{"input_tokens":2,"cost_usd":1}}
{"kind":"result","usage":{"input_tokens":10,"cache_read_tokens":40,"cost_usd":0.5,"cost_source":"estimated"}}"#);
        u.record(r#"{"kind":"result","usage":{"output_tokens":11}}"#);
        assert_eq!(
            (u.cost, u.tokens, u.estimated, u.unpriced),
            (0.5, 61, true, true)
        );
    }
}
