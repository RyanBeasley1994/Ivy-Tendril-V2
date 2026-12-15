//! A separate, closed tool list for Global chat. Never forward arbitrary MCP
//! names, HTTP paths or Chief actions supplied by a model or support ticket.
use super::{
    dispatch::{McpDispatcher, ToolCallError, ToolOutcome},
    redact::redact_value,
    tools::{tool, McpToolDefinition},
    validate::validate_arguments,
};
use serde_json::{json, Value};

pub(super) fn tools() -> Vec<McpToolDefinition> {
    vec![
        tool("manager_consult", "Read project manager reports, current assignments and memory. Supply an exact project or a cross-project memory query.",
             json!({"project":{"type":"string"},"query":{"type":"string"},"memory":{"type":"string"}}), &[]),
        tool("support_search", "Search the latest 100 Support tickets by ID, subject, partner, handoff project or status. Defaults to open tickets.",
             json!({"query":{"type":"string"},"include_done":{"type":"boolean"}}), &[]),
        tool("support_ticket", "Read one Support ticket, including internal notes and its handoff. Does not mark it read. Use before to page backwards from a message ID.",
             json!({"id":{"type":"string"},"before":{"type":"string"}}), &["id"]),
        tool("support_handoff", "Only on explicit operator request, hand an open ticket to its repo manager. Read support_ticket first. Use investigate unless the operator explicitly requested a fix or reply. For an existing assignment supply existing_session only to send an explicitly requested follow-up.",
             json!({"id":{"type":"string"},"project":{"type":"string"},"scope":{"type":"string","enum":["investigate","fix","reply","fix_and_reply"]},"instructions":{"type":"string"},"existing_session":{"type":"string"}}), &["id","project","scope"]),
    ]
}

fn summary(t: &Value) -> Value {
    json!({"id":t["id"], "subject":t["subject"], "partner":t["partner"]["name"],
        "priority":t["priority"], "status":t["status"], "updatedAt":t["updatedAt"],
        "needsReply":t["needsReply"], "handoff":t["handoff"], "triage":t["triage"]})
}

fn search(board: &Value, query: &str) -> Result<Value, String> {
    let q = query.trim().to_lowercase();
    let tickets = board["tickets"].as_array().ok_or("Missing ticket list")?;
    let matches: Vec<_> = tickets
        .iter()
        .filter(|t| {
            [
                &t["id"],
                &t["subject"],
                &t["partner"]["name"],
                &t["handoff"]["project"],
                &t["status"],
            ]
            .iter()
            .any(|v| v.as_str().is_some_and(|s| s.to_lowercase().contains(&q)))
        })
        .map(summary)
        .collect();
    Ok(json!({"boardSize":tickets.len(), "tickets":matches}))
}

fn detail(ticket: &Value, before: Option<&str>) -> Result<Value, String> {
    let messages = ticket["messages"]
        .as_array()
        .ok_or("Missing ticket conversation")?;
    let end = match before {
        None => messages.len(),
        Some(id) => messages
            .iter()
            .position(|m| m["id"] == id)
            .ok_or("Unknown message ID")?,
    };
    let start = end.saturating_sub(20);
    let mut result = summary(ticket);
    let page: Vec<_> = messages[start..end]
        .iter()
        .map(|m| {
            let body = m["content"].as_str().unwrap_or_default();
            json!({"id":m["id"], "authorType":m["authorType"], "createdAt":m["createdAt"],
            "isInternal":m["isInternal"], "content":body.chars().take(2000).collect::<String>(),
            "truncated":body.chars().nth(2000).is_some()})
        })
        .collect();
    result["messages"] = json!(page);
    if start > 0 {
        result["nextBefore"] = messages[start]["id"].clone();
    }
    Ok(result)
}

pub(super) async fn call(
    client: &McpDispatcher,
    name: &str,
    args: Value,
) -> Result<ToolOutcome, ToolCallError> {
    let def = tools()
        .into_iter()
        .find(|d| d.name == name)
        .ok_or_else(|| ToolCallError::UnknownTool(name.into()))?;
    let args = if args.is_null() { json!({}) } else { args };
    validate_arguments(&def.input_schema, &args).map_err(ToolCallError::InvalidParams)?;
    let query = args["query"].as_str().unwrap_or_default();
    let result = match name {
        "manager_consult" => client.post("/api/projects/chief", &json!({
            "action":"consult","project":args["project"],"query":query,"memory":args["memory"]
        })).await,
        "support_search" => {
            let all = args["include_done"].as_bool().unwrap_or(false);
            client.get(&format!("/api/support/tickets?includeDone={all}")).await.and_then(|board| search(&board, query))
        }
        "support_ticket" | "support_handoff" => {
            let id = args["id"].as_str().unwrap_or_default();
            if id.is_empty() || id.len()>160 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'-'|b'_')) {
                return Err(ToolCallError::InvalidParams("Invalid ticket ID".into()));
            }
            if name == "support_handoff" {
                let body = json!({"project":args["project"], "globalScope":args["scope"],
                    "instructions":args["instructions"].as_str().unwrap_or(""),
                    "existingSession":args["existing_session"]});
                match client.post(&format!("/api/support/tickets/{id}/handoff"), &body).await {
                    Ok(v) => Ok(v),
                    Err(_) => return Ok(ToolOutcome::error("Handoff not confirmed. Check support_ticket for status and existing manager before retrying. Never duplicate a request.")),
                }
            } else {
                client.get(&format!("/api/support/tickets/{id}")).await.and_then(|t| detail(&t,args["before"].as_str()))
            }
        }
        _ => return Err(ToolCallError::UnknownTool(name.into())),
    };
    Ok(match result {
        Ok(data) => ToolOutcome::structured(redact_value(&data)),
        Err(_) => ToolOutcome::error("Forge lookup failed. Check the project, ticket ID or Support connection. No changes made."),
    })
}

// Use the daemon's CLI and home. Credentials stay with the local transport.
pub(crate) fn launch_args(home: &std::path::Path, agent: &str) -> Vec<String> {
    let command = std::env::current_exe()
        .ok()
        .filter(|p| p.file_stem().is_some_and(|s| s == "tendril"))
        .unwrap_or_else(|| "tendril".into());
    let args = json!(["--home", home, "mcp", "--global-manager"]);
    match agent.to_ascii_lowercase().as_str() {
        "codex" => vec![
            "-c".into(),
            format!(
                "mcp_servers.forge={{command={},args={args}}}",
                json!(command)
            ),
        ],
        "claude" => vec![
            "--mcp-config".into(),
            json!({"mcpServers":{"forge":{"command":command,"args":args}}}).to_string(),
        ],
        _ => Vec::new(),
    }
}
