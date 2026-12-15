//! A persistent coordinator and read-only lookup of project managers and memory.
use super::{bad, Response};
use crate::state::AppState;
use axum::Json;
use serde_json::{json, Value};
use tendril_core::{
    chat::{
        manager_brief::{is_briefing, is_quiet, manager_session_id, GLOBAL_BRIEF, GLOBAL_MANAGER},
        ChatMessage,
    },
    project_memory,
};

pub(super) async fn conversation(state: &AppState) -> Response {
    let chats = &state.chat_manager;
    let id = GLOBAL_MANAGER;
    if chats.inspect_session(id, |_| ()).await.is_err() {
        // Never overwrite an unreadable conversation.
        if tendril_core::chat::get_chats_dir(&state.tendril_home)
            .join(format!("{id}.json"))
            .try_exists()
            .map_err(bad)?
        {
            return Err(bad(
                "Could not read the existing global manager conversation",
            ));
        }
        chats
            .get_or_create_session_with_id(id, "Global manager")
            .await
            .map_err(bad)?;
    }
    let briefing = chats
        .inspect_session(id, |s| {
            s.messages
                .iter()
                .find(|m| m.role == "system" && is_briefing(&m.content))
                .map(|m| (m.id.clone(), m.content == GLOBAL_BRIEF))
        })
        .await
        .map_err(bad)?;
    if !chats.is_generating(id).await {
        match briefing {
            None => chats
                .add_message(
                    id,
                    ChatMessage {
                        id: uuid::Uuid::new_v4().to_string(),
                        role: "system".into(),
                        content: GLOBAL_BRIEF.into(),
                        timestamp: chrono::Utc::now(),
                        raw_stream: None,
                        agent_id: None,
                        model_id: None,
                        effort: None,
                    },
                )
                .await
                .map_err(bad)?,
            Some((key, false)) => chats
                .replace_message_content(id, &key, GLOBAL_BRIEF)
                .await
                .map_err(bad)?,
            _ => {}
        }
    }
    Ok(Json(json!({"id":id})))
}

fn clip(s: &str, limit: usize) -> String {
    let mut text: String = s.chars().take(limit).collect();
    if text.len() < s.len() {
        text.push('…');
    }
    text
}

pub(super) async fn consult(
    state: &AppState,
    project: Option<String>,
    query: String,
    memory: Option<String>,
) -> Response {
    let config = tendril_core::config::load_config(&state.config_path).map_err(bad)?;
    let names: Vec<_> = config.projects.iter().map(|p| p.name.clone()).collect();
    if let Some(name) = &project {
        if !names.contains(name)
            || names
                .iter()
                .filter(|n| manager_session_id(n) == manager_session_id(name))
                .count()
                != 1
        {
            return Err(bad("Unknown or ambiguous project"));
        }
    } else if query.trim().is_empty() || memory.is_some() {
        return Err(bad("Choose a project or provide a search query"));
    }
    let home = state.tendril_home.clone();
    let target = project.clone();
    let notes = tokio::task::spawn_blocking(move || {
        let mut results = Vec::new();
        let paths = project_memory::paths_in(&query);
        for name in names
            .iter()
            .filter(|n| target.as_ref().is_none_or(|t| t == *n))
        {
            let entries = project_memory::list(&home, name);
            if let Some(slug) = &memory {
                let entry = entries
                    .iter()
                    .find(|e| &e.slug == slug)
                    .ok_or("Memory not found")?;
                return Ok::<Value, &str>(json!(entry));
            }
            if query.trim().is_empty() {
                return Ok(json!(entries
                    .iter()
                    .map(|e| json!({"slug":e.slug,"title":e.title,"updated":e.updated}))
                    .collect::<Vec<_>>()));
            }
            for (score, e) in project_memory::recall(&entries, &query, &paths, 6) {
                results.push((
                    score,
                    json!({"project":name,"slug":e.slug,"title":e.title,
                    "updated":e.updated,"excerpt":clip(&e.body,600)}),
                ));
            }
        }
        results.sort_by(|a, b| b.0.total_cmp(&a.0));
        Ok(Value::Array(
            results.into_iter().take(12).map(|(_, v)| v).collect(),
        ))
    })
    .await
    .map_err(bad)?
    .map_err(bad)?;
    let Some(name) = project else {
        return Ok(Json(json!({"memories":notes})));
    };
    let mut sessions = vec![("Main".to_string(), manager_session_id(&name))];
    sessions.extend(
        crate::manager_tabs::list(&state.tendril_home, &name)
            .into_iter()
            .filter(|t| {
                t.open()
                    && t.session_id
                        == tendril_core::chat::manager_brief::tab_session_id(&name, &t.id)
            })
            .map(|t| (t.title, t.session_id)),
    );
    let mut managers = Vec::new();
    for (title, id) in sessions {
        let replies = state
            .chat_manager
            .inspect_session(&id, |s| {
                s.messages
                    .iter()
                    .rev()
                    .filter(|m| {
                        m.role == "assistant"
                            && !m.content.trim().is_empty()
                            && !is_quiet(&m.content)
                    })
                    .take(2)
                    .map(|m| json!({"at":m.timestamp,"text":clip(&m.content,800)}))
                    .collect::<Vec<_>>()
            })
            .await
            .ok();
        managers.push(json!({"title":title,"running":state.chat_manager.is_generating(&id).await,"recentReplies":replies}));
    }
    let board = super::load(&state.tendril_home).map_err(bad)?;
    let orders: Vec<_> = board
        .orders
        .iter()
        .rev()
        .filter(|o| o.project == name)
        .take(6)
        .collect();
    let activity = crate::manager_activity::load(&state.tendril_home, &name, 5);
    Ok(Json(
        json!({"project":name,"managers":managers,"memories":notes,"orders":orders,"activity":activity}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tendril_core::project_memory::{write, MemoryInput};

    #[tokio::test]
    async fn global_manager_reopens_and_consults_without_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new(dir.path().to_owned(), "test".into()));
        std::fs::write(
            &state.config_path,
            "projects:\n  - name: Web\n  - name: Shop\n",
        )
        .unwrap();
        for project in ["Web", "Shop"] {
            write(
                dir.path(),
                project,
                MemoryInput {
                    title: format!("{project} checkout"),
                    body: format!("{project} receipt policy"),
                    ..Default::default()
                },
            )
            .unwrap();
        }
        for _ in 0..2 {
            assert_eq!(conversation(&state).await.unwrap().0["id"], GLOBAL_MANAGER);
        }
        assert_eq!(
            state
                .chat_manager
                .get_session(GLOBAL_MANAGER)
                .await
                .unwrap()
                .messages
                .len(),
            1
        );
        assert_ne!(GLOBAL_MANAGER, manager_session_id("_global"));
        let all = consult(&state, None, "receipt".into(), None)
            .await
            .unwrap()
            .0;
        assert_eq!(all["memories"].as_array().unwrap().len(), 2);
        let one = consult(&state, Some("Web".into()), "receipt".into(), None)
            .await
            .unwrap()
            .0;
        assert_eq!(one["memories"][0]["project"], "Web");
        assert!(!one.to_string().contains("Shop"));
        assert!(consult(&state, Some("../wrong".into()), "".into(), None)
            .await
            .is_err());
        assert!(super::super::load(dir.path()).unwrap().orders.is_empty());
    }
}
