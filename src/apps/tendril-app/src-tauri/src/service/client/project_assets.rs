//! A project's memory files and its repo-asset import — the routes behind Settings' project memory
//! table (`EditProjectMemorySheet`) and `ImportRepoAssetsDialog`.
//!
//! Plain JSON passthrough, like the vault calls: the shapes are the daemon's
//! (`routes/projects/memory.rs`, `routes/projects/repo_assets.rs`) and are not re-declared here.

use super::{path_segment, TendrilClient, CLONE_TIMEOUT};
use crate::error::BridgeError;

impl TendrilClient {
    async fn project_assets_request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<serde_json::Value>,
        failure_code: &str,
        action: &str,
        timeout: Option<std::time::Duration>,
    ) -> Result<serde_json::Value, BridgeError> {
        let url = format!("{}{}", self.base_url, path);
        let mut request = self.client.request(method, &url).headers(self.headers());
        if let Some(body) = body {
            request = request.json(&body);
        }
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        let resp = request.send().await?;
        if !resp.status().is_success() {
            // `expect_success` answers `Err` for every non-2xx status, carrying the daemon's message.
            Self::expect_success(resp, failure_code, action).await?;
            return Err(BridgeError::new(
                failure_code,
                format!("Could not {action}"),
            ));
        }
        Ok(resp.json().await?)
    }

    /// A call to the Security view's routes (`/api/security/*`): the scanner's status, model, targets and scans.
    /// One entry point rather than a command per route; the path is held to that prefix so this cannot be
    /// used to reach anything else on the daemon.
    pub async fn security_request(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, BridgeError> {
        let method = match method {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            _ => return Err(BridgeError::new("SECURITY_BAD_REQUEST", "Unsupported method")),
        };
        let clean = path.strip_prefix("/api/security/").map(|rest| !rest.is_empty() && rest.split('/').all(|part| {
            !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        }));
        if clean != Some(true) {
            return Err(BridgeError::new("SECURITY_BAD_REQUEST", "Not a security path"));
        }
        self.project_assets_request(method, path, body, "SECURITY_FAILED", "reach the security scanner", Some(std::time::Duration::from_secs(30)))
            .await
    }

    /// The public API's keys (never their secrets).
    pub async fn list_api_keys(&self) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(reqwest::Method::GET, "/api/api-keys", None, "API_KEYS_FAILED", "list the API keys", None)
            .await
    }

    /// Creates a key. The response holds the secret, which is shown once and never stored in the clear.
    pub async fn create_api_key(&self, name: &str, write: bool) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            "/api/api-keys",
            Some(serde_json::json!({ "name": name, "write": write })),
            "API_KEY_CREATE_FAILED",
            "create the API key",
            None,
        )
        .await
    }

    pub async fn revoke_api_key(&self, id: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::DELETE,
            &format!("/api/api-keys/{}", path_segment(id)),
            None,
            "API_KEY_REVOKE_FAILED",
            "revoke the API key",
            None,
        )
        .await
    }

    /// The SSH keys authorised for the machine's shell user (404 when the server does not manage them).
    pub async fn list_ssh_keys(&self) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(reqwest::Method::GET, "/api/ssh-keys", None, "SSH_KEYS_FAILED", "list the SSH keys", None)
            .await
    }

    /// Issues a key pair. The response holds the private key, shown once and never stored.
    pub async fn create_ssh_key(&self, name: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            "/api/ssh-keys",
            Some(serde_json::json!({ "name": name })),
            "SSH_KEY_CREATE_FAILED",
            "issue the SSH key",
            None,
        )
        .await
    }

    pub async fn revoke_ssh_key(&self, fingerprint: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::DELETE,
            &format!("/api/ssh-keys/{}", path_segment(fingerprint)),
            None,
            "SSH_KEY_REVOKE_FAILED",
            "revoke the SSH key",
            None,
        )
        .await
    }

    /// Starts a worker task directly, with no manager turn.
    pub async fn start_manager_task(&self, project: &str, body: serde_json::Value) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            &format!("/api/projects/{}/manager/tasks", path_segment(project)),
            Some(body),
            "TASK_START_FAILED",
            "start the task",
            None,
        )
        .await
    }

    /// Settles a finished task: removes its worktree.
    pub async fn settle_manager_task(&self, project: &str, id: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            &format!("/api/projects/{}/manager/tasks/{}/clean", path_segment(project), path_segment(id)),
            Some(serde_json::json!({ "force": false })),
            "TASK_SETTLE_FAILED",
            "settle the task",
            None,
        )
        .await
    }

    /// The screenshots and recordings a mission's workers attached, grouped by milestone.
    pub async fn mission_evidence(&self, mission_id: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/missions/{}/evidence", path_segment(mission_id)),
            None,
            "MISSION_EVIDENCE_FAILED",
            "read the mission's evidence",
            None,
        )
        .await
    }

    /// Every screenshot and recording attached to any of the project's plans.
    pub async fn project_evidence(&self, project_name: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/evidence", path_segment(project_name)),
            None,
            "PROJECT_EVIDENCE_FAILED",
            "read the project's evidence",
            None,
        )
        .await
    }

    /// The global engines and the rate-limit fallback chain.
    pub async fn get_global_engine(&self) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(reqwest::Method::GET, "/api/engine", None, "GLOBAL_ENGINE_FAILED", "read the global engines", None)
            .await
    }

    /// Sets global roles (`null` clears one) and/or replaces the fallback chain.
    pub async fn set_global_engine(&self, body: serde_json::Value) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::PUT,
            "/api/engine",
            Some(body),
            "GLOBAL_ENGINE_SET_FAILED",
            "save the global engines",
            None,
        )
        .await
    }

    /// The project's engine per role.
    pub async fn get_project_engine(&self, project_name: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/engine", path_segment(project_name)),
            None,
            "PROJECT_ENGINE_FAILED",
            "read the project's engines",
            None,
        )
        .await
    }

    /// Sets (or, with `null`, clears) the engine of the roles named in `roles`.
    pub async fn set_project_engine(
        &self,
        project_name: &str,
        roles: serde_json::Value,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::PUT,
            &format!("/api/projects/{}/engine", path_segment(project_name)),
            Some(serde_json::json!({ "roles": roles })),
            "PROJECT_ENGINE_FAILED",
            "change the project's engines",
            None,
        )
        .await
    }

    pub async fn deployments(&self, project: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(reqwest::Method::GET, &format!("/api/projects/{}/deployments", path_segment(project)), None, "HEALTH_FAILED", "read deployments", None).await
    }

    pub async fn chief(&self, action: Option<serde_json::Value>) -> Result<serde_json::Value, BridgeError> {
        let method = if action.is_some() { reqwest::Method::POST } else { reqwest::Method::GET };
        self.project_assets_request(method, "/api/projects/chief", action, "CHIEF_FAILED", "coordinate projects", None).await
    }

    pub async fn managers_status(&self) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            "/api/projects/managers",
            None,
            "MANAGERS_STATUS_FAILED",
            "read the managers' status",
            None,
        )
        .await
    }

    /// Project name to the owner of its first repo's `origin` remote.
    pub async fn project_owners(&self) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            "/api/projects/owners",
            None,
            "PROJECT_OWNERS_FAILED",
            "read the projects' owners",
            None,
        )
        .await
    }

    /// The project's Factory Manager chat session, created on first use.
    pub async fn get_project_manager(
        &self,
        project_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            &format!("/api/projects/{}/manager", path_segment(project_name)),
            None,
            "PROJECT_MANAGER_FAILED",
            "open the project's manager",
            None,
        )
        .await
    }

    /// The Telegram bot: its status, or one of the changes Settings makes to it.
    pub async fn telegram(&self, action: &str, token: Option<String>) -> Result<serde_json::Value, BridgeError> {
        let (method, path, body) = match action {
            "status" => (reqwest::Method::GET, "/api/telegram".to_string(), None),
            "set" => (
                reqwest::Method::PUT,
                "/api/telegram".to_string(),
                Some(serde_json::json!({ "token": token.unwrap_or_default() })),
            ),
            "remove" => (reqwest::Method::DELETE, "/api/telegram".to_string(), None),
            "unpair" | "test" => (reqwest::Method::POST, format!("/api/telegram/{action}"), None),
            other => {
                return Err(BridgeError::new("TELEGRAM_FAILED", format!("'{other}' is not something Telegram settings can do")))
            }
        };
        self.project_assets_request(method, &path, body, "TELEGRAM_FAILED", "update the Telegram bot", None)
            .await
    }

    /// A project's extra manager tabs: `list` them, `open` a new one (`plain` for bare Claude Code), or `close` /
    /// `reopen` / `rename` / `handoff` one (leave a plain chat to carry on alone toward `goal`).
    pub async fn manager_tabs(
        &self,
        project_name: &str,
        action: &str,
        tab_id: Option<&str>,
        title: Option<String>,
        plain: bool,
        goal: Option<String>,
    ) -> Result<serde_json::Value, BridgeError> {
        let base = format!("/api/projects/{}/manager/tabs", path_segment(project_name));
        let (method, path, body) = match (action, tab_id) {
            ("list", _) => (reqwest::Method::GET, base, None),
            ("open", _) => (reqwest::Method::POST, base, Some(serde_json::json!({ "title": title, "plain": plain }))),
            ("close" | "reopen" | "rename" | "handoff", Some(id)) => (
                reqwest::Method::POST,
                format!("{base}/{}", path_segment(id)),
                Some(serde_json::json!({ "action": action, "title": title, "goal": goal })),
            ),
            (other, _) => {
                return Err(BridgeError::new("MANAGER_TABS_FAILED", format!("'{other}' is not something a manager tab can do")))
            }
        };
        self.project_assets_request(method, &path, body, "MANAGER_TABS_FAILED", "change the manager tabs", None).await
    }

    /// A project's recurring manager schedules (the Automations view): `list` them, `add` one (a cron, the prompt,
    /// and optionally the manager tab it goes to), or `remove` one by id.
    #[allow(clippy::too_many_arguments)]
    pub async fn manager_schedules(
        &self,
        project_name: &str,
        action: &str,
        id: Option<&str>,
        cron: Option<String>,
        note: Option<String>,
        utc_offset_minutes: i32,
        session: Option<String>,
    ) -> Result<serde_json::Value, BridgeError> {
        let base = format!("/api/projects/{}/manager/schedules", path_segment(project_name));
        let (method, path, body) = match (action, id) {
            ("list", _) => (reqwest::Method::GET, base, None),
            ("add", _) => (
                reqwest::Method::POST,
                base,
                Some(serde_json::json!({ "cron": cron.unwrap_or_default(), "note": note.unwrap_or_default(), "utcOffsetMinutes": utc_offset_minutes, "session": session })),
            ),
            ("remove", Some(id)) if !id.is_empty() => (reqwest::Method::DELETE, format!("{base}/{}", path_segment(id)), None),
            (other, _) => return Err(BridgeError::new("SCHEDULES_FAILED", format!("'{other}' is not something a schedule can do"))),
        };
        self.project_assets_request(method, &path, body, "SCHEDULES_FAILED", "change the automations", None).await
    }

    /// The tasks the project's manager handed straight to an agent: running, and finished but not yet
    /// cleaned up.
    pub async fn list_manager_tasks(
        &self,
        project_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/manager/tasks", path_segment(project_name)),
            None,
            "MANAGER_TASKS_FAILED",
            "list the manager's tasks",
            None,
        )
        .await
    }

    /// What the manager did on the turns the daemon started.
    pub async fn project_manager_activity(&self, project_name: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/activity", path_segment(project_name)),
            None,
            "MANAGER_ACTIVITY_FAILED",
            "load the manager's activity",
            None,
        )
        .await
    }

    /// The project's open pull requests that are the operator's or wait on their review.
    pub async fn project_my_prs(&self, project_name: &str) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/my-prs", path_segment(project_name)),
            None,
            "MY_PRS_FAILED",
            "list your pull requests",
            None,
        )
        .await
    }

    /// The Docker containers that belong to the project.
    pub async fn project_docker(
        &self,
        project_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/docker", path_segment(project_name)),
            None,
            "PROJECT_DOCKER_FAILED",
            "list the project's containers",
            None,
        )
        .await
    }

    pub async fn list_project_memory(
        &self,
        project_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/memory", path_segment(project_name)),
            None,
            "PROJECT_MEMORY_FAILED",
            "list project memories",
            None,
        )
        .await
    }

    pub async fn get_project_memory(
        &self,
        project_name: &str,
        file_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!(
                "/api/projects/{}/memory/{}",
                path_segment(project_name),
                path_segment(file_name)
            ),
            None,
            "PROJECT_MEMORY_FAILED",
            "read the memory file",
            None,
        )
        .await
    }

    pub async fn put_project_memory(
        &self,
        project_name: &str,
        file_name: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::PUT,
            &format!(
                "/api/projects/{}/memory/{}",
                path_segment(project_name),
                path_segment(file_name)
            ),
            Some(body),
            "PROJECT_MEMORY_FAILED",
            "save the memory file",
            None,
        )
        .await
    }

    pub async fn delete_project_memory(
        &self,
        project_name: &str,
        file_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::DELETE,
            &format!(
                "/api/projects/{}/memory/{}",
                path_segment(project_name),
                path_segment(file_name)
            ),
            None,
            "PROJECT_MEMORY_FAILED",
            "delete the memory file",
            None,
        )
        .await
    }

    /// Any `/api/support/*` call, for the Support page. Restricted to that prefix so this is not a
    /// general daemon proxy.
    pub async fn support_request(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, BridgeError> {
        if !path.starts_with("/api/support/") || path.contains("..") {
            return Err(BridgeError::new("SUPPORT_PATH", format!("'{path}' is not a support route")));
        }
        let method = match method.to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            "DELETE" => reqwest::Method::DELETE,
            other => return Err(BridgeError::new("SUPPORT_METHOD", format!("'{other}' is not supported"))),
        };
        self.project_assets_request(
            method,
            path,
            body,
            "SUPPORT_FAILED",
            "reach Support",
            Some(std::time::Duration::from_secs(60)),
        )
        .await
    }

    /// The agent sign-in routes, `/api/agents/{agent}/login[/code]`. `code` picks the code route.
    pub async fn agent_login_request(
        &self,
        method: &str,
        agent: &str,
        code: bool,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, BridgeError> {
        let method = match method.to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "DELETE" => reqwest::Method::DELETE,
            other => return Err(BridgeError::new("AGENT_LOGIN_METHOD", format!("'{other}' is not supported"))),
        };
        let path = format!(
            "/api/agents/{}/login{}",
            path_segment(agent),
            if code { "/code" } else { "" }
        );
        self.project_assets_request(
            method,
            &path,
            body,
            "AGENT_LOGIN_FAILED",
            "sign the agent in",
            Some(std::time::Duration::from_secs(90)),
        )
        .await
    }

    /// The two Claude subscriptions, or with `remove_fallback`, signs the fallback one out.
    pub async fn claude_accounts(&self, remove_fallback: bool) -> Result<serde_json::Value, BridgeError> {
        let (method, path) = if remove_fallback {
            (reqwest::Method::DELETE, "/api/agents/claude/accounts/fallback")
        } else {
            (reqwest::Method::GET, "/api/agents/claude/accounts")
        };
        self.project_assets_request(method, path, None, "CLAUDE_ACCOUNTS_FAILED", "read the Claude accounts", None)
            .await
    }

    pub async fn list_project_links(
        &self,
        project_name: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::GET,
            &format!("/api/projects/{}/links", path_segment(project_name)),
            None,
            "PROJECT_LINKS_FAILED",
            "list the project's hosted links",
            None,
        )
        .await
    }

    pub async fn set_project_link(
        &self,
        project_name: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            &format!("/api/projects/{}/links", path_segment(project_name)),
            Some(body),
            "PROJECT_LINKS_FAILED",
            "save the hosted link",
            None,
        )
        .await
    }

    /// One call to the project's co-programming routes. `suffix` is what follows `/peers`
    /// (`""`, `/invite`, `/accept`, `/<id>`, `/<id>/messages`, `/<id>/read`).
    pub async fn peer_request(
        &self,
        project_name: &str,
        method: &str,
        suffix: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, BridgeError> {
        let method = match method {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "DELETE" => reqwest::Method::DELETE,
            other => return Err(BridgeError::new("PEER_FAILED", format!("Unsupported method {other}"))),
        };
        self.project_assets_request(
            method,
            &format!("/api/projects/{}/peers{}", path_segment(project_name), suffix),
            body,
            "PEER_FAILED",
            "reach your collaborators",
            Some(std::time::Duration::from_secs(20)),
        )
        .await
    }

    pub async fn delete_project_link(
        &self,
        project_name: &str,
        slug: &str,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::DELETE,
            &format!(
                "/api/projects/{}/links/{}",
                path_segment(project_name),
                path_segment(slug)
            ),
            None,
            "PROJECT_LINKS_FAILED",
            "remove the hosted link",
            None,
        )
        .await
    }

    /// Scanning may clone a git URL first, so it gets the clone timeout rather than the shared 10s.
    pub async fn scan_repo_assets(
        &self,
        project_name: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            &format!(
                "/api/projects/{}/repo-assets/scan",
                path_segment(project_name)
            ),
            Some(body),
            "REPO_ASSETS_FAILED",
            "scan the repository",
            Some(CLONE_TIMEOUT),
        )
        .await
    }

    pub async fn import_repo_assets(
        &self,
        project_name: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, BridgeError> {
        self.project_assets_request(
            reqwest::Method::POST,
            &format!(
                "/api/projects/{}/repo-assets/import",
                path_segment(project_name)
            ),
            Some(body),
            "REPO_ASSETS_FAILED",
            "import from the repository",
            Some(CLONE_TIMEOUT),
        )
        .await
    }
}
