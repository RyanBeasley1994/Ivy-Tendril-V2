//! Chat sessions, their messages and turns, and the queue of work waiting behind a running turn.

use super::{path_segment, TendrilClient};
use crate::error::BridgeError;
use crate::models::{
    ChatQueuedItemDto, ChatSessionDto, CreateSessionDto, EarlierChatMessagesDto, EnqueueItemDto,
    ExecuteTurnDto, PostMessageDto,
};
use serde_json::json;

impl TendrilClient {
    pub async fn list_chat_sessions(
        &self,
        summary: bool,
    ) -> Result<Vec<ChatSessionDto>, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions{}",
            self.base_url,
            if summary { "?summary=true" } else { "" }
        );
        // A laptop waking up can retain a dead pooled connection. Only retry this
        // idempotent read, once, on a fresh connection. Never replay chat submissions.
        let mut client = self.client.clone();
        for attempt in 0..2 {
            if attempt == 1 {
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                client = Self::http_client();
            }
            let response = client
                .get(&url)
                .headers(self.headers())
                .timeout(std::time::Duration::from_secs(if attempt == 0 {
                    10
                } else {
                    30
                }))
                .send()
                .await;
            let result = match response {
                Ok(resp) if resp.status().is_success() => resp.json::<Vec<ChatSessionDto>>().await,
                Ok(resp) => {
                    let status = resp.status();
                    if matches!(status.as_u16(), 502 | 503 | 504) {
                        if attempt == 0 {
                            continue;
                        }
                        return Err(BridgeError::new(
                            "HTTP_ERROR",
                            format!(
                                "The conversation service is temporarily unavailable ({status})."
                            ),
                        ));
                    }
                    if matches!(status.as_u16(), 401 | 403) {
                        return Err(BridgeError::unauthenticated("Access to conversations was denied. Check the server connection and sign-in."));
                    }
                    return Err(BridgeError::new(
                        "LIST_CHAT_SESSIONS_FAILED",
                        format!("Could not load conversations ({status})."),
                    ));
                }
                Err(err) => Err(err),
            };
            match result {
                Ok(sessions) => return Ok(sessions),
                Err(e)
                    if attempt == 0
                        && (e.is_timeout() || e.is_connect() || e.is_request() || e.is_body()) =>
                {
                    continue
                }
                Err(e) if e.is_timeout() => {
                    return Err(BridgeError::new(
                        "HTTP_ERROR",
                        "The server timed out while loading conversations.",
                    ))
                }
                Err(e) if e.is_decode() => {
                    return Err(BridgeError::new(
                        "LIST_CHAT_SESSIONS_FAILED",
                        "The server returned an unreadable conversation list.",
                    ))
                }
                Err(_) => {
                    return Err(BridgeError::disconnected(
                        "Lost the connection while loading conversations.",
                    ))
                }
            }
        }
        unreachable!("The second attempt always returns")
    }

    pub async fn create_chat_session(
        &self,
        req: CreateSessionDto,
    ) -> Result<ChatSessionDto, BridgeError> {
        let url = format!("{}/api/chat/sessions", self.base_url);
        let resp = self
            .client
            .post(&url)
            .headers(self.headers())
            .json(&req)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "CREATE_CHAT_SESSION_FAILED",
                format!("Failed to create chat session ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    /// `tail` limits the messages to the newest that many; `totalMessages` then says how many exist.
    pub async fn get_chat_session(
        &self,
        id: &str,
        tail: Option<usize>,
    ) -> Result<ChatSessionDto, BridgeError> {
        let mut url = format!("{}/api/chat/sessions/{}", self.base_url, path_segment(id));
        if let Some(n) = tail {
            url.push_str(&format!("?tail={n}"));
        }
        let resp = self.client.get(&url).headers(self.headers()).send().await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "GET_CHAT_SESSION_FAILED",
                format!("Failed to get chat session '{id}' ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    /// One page of the messages before `before`, oldest first, and whether more precede them.
    pub async fn get_earlier_chat_messages(
        &self,
        id: &str,
        before: &str,
        limit: usize,
    ) -> Result<EarlierChatMessagesDto, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/messages?before={}&limit={limit}",
            self.base_url,
            path_segment(id),
            path_segment(before)
        );
        let resp = self.client.get(&url).headers(self.headers()).send().await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "GET_EARLIER_CHAT_MESSAGES_FAILED",
                format!("Failed to load earlier messages ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    pub async fn update_chat_session(
        &self,
        id: &str,
        title: &str,
    ) -> Result<ChatSessionDto, BridgeError> {
        let url = format!("{}/api/chat/sessions/{}", self.base_url, path_segment(id));
        let resp = self
            .client
            .put(&url)
            .headers(self.headers())
            .json(&json!({ "title": title }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "UPDATE_CHAT_SESSION_FAILED",
                format!("Failed to update chat session '{id}' ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    pub async fn delete_chat_session(&self, id: &str) -> Result<(), BridgeError> {
        let url = format!("{}/api/chat/sessions/{}", self.base_url, path_segment(id));
        let resp = self
            .client
            .delete(&url)
            .headers(self.headers())
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "DELETE_CHAT_SESSION_FAILED",
                format!("Failed to delete chat session '{id}' ({status}): {text}"),
            ));
        }
        Ok(())
    }

    pub async fn post_chat_message(
        &self,
        id: &str,
        req: PostMessageDto,
    ) -> Result<serde_json::Value, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/messages",
            self.base_url,
            path_segment(id)
        );
        let resp = self
            .client
            .post(&url)
            .headers(self.headers())
            .json(&req)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "POST_CHAT_MESSAGE_FAILED",
                format!("Failed to post chat message ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    pub async fn execute_chat_turn(
        &self,
        id: &str,
        req: ExecuteTurnDto,
    ) -> Result<(), BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/execute",
            self.base_url,
            path_segment(id)
        );
        let resp = self
            .client
            .post(&url)
            .headers(self.headers())
            .json(&req)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "EXECUTE_CHAT_TURN_FAILED",
                format!("Failed to execute chat turn ({status}): {text}"),
            ));
        }
        Ok(())
    }

    pub async fn cancel_chat_turn(&self, id: &str) -> Result<bool, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/cancel",
            self.base_url,
            path_segment(id)
        );
        let resp = self
            .client
            .post(&url)
            .headers(self.headers())
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "CANCEL_CHAT_TURN_FAILED",
                format!("Failed to cancel chat turn ({status}): {text}"),
            ));
        }
        let val: serde_json::Value = resp.json().await?;
        Ok(val
            .get("cancelled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true))
    }

    pub async fn answer_chat_questions(
        &self,
        session_id: &str,
        message_id: &str,
        answers: std::collections::HashMap<String, Vec<String>>,
    ) -> Result<ChatSessionDto, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/messages/{}/answers",
            self.base_url,
            path_segment(session_id),
            path_segment(message_id)
        );
        let resp = self
            .client
            .post(&url)
            .headers(self.headers())
            .json(&json!({ "answers": answers }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "ANSWER_CHAT_QUESTIONS_FAILED",
                format!("Failed to answer chat questions ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    /// The sessions the daemon says are in the middle of a turn.
    pub async fn chat_generating(&self) -> Result<Vec<String>, BridgeError> {
        let url = format!("{}/api/chat/generating", self.base_url);
        let resp = self.client.get(&url).headers(self.headers()).send().await?;
        if !resp.status().is_success() {
            let status = resp.status();
            return Err(BridgeError::new(
                "CHAT_GENERATING_FAILED",
                format!("Failed to read working chats ({status})"),
            ));
        }
        let body: serde_json::Value = resp.json().await?;
        Ok(body["sessions"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn get_chat_queue(&self, id: &str) -> Result<Vec<ChatQueuedItemDto>, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/queue",
            self.base_url,
            path_segment(id)
        );
        let resp = self.client.get(&url).headers(self.headers()).send().await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "GET_CHAT_QUEUE_FAILED",
                format!("Failed to get chat queue ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    pub async fn enqueue_chat_message(
        &self,
        id: &str,
        req: EnqueueItemDto,
    ) -> Result<ChatQueuedItemDto, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/queue",
            self.base_url,
            path_segment(id)
        );
        let resp = self
            .client
            .post(&url)
            .headers(self.headers())
            .json(&req)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "ENQUEUE_CHAT_MESSAGE_FAILED",
                format!("Failed to enqueue chat message ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }

    pub async fn clear_chat_queue(&self, id: &str) -> Result<(), BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/queue",
            self.base_url,
            path_segment(id)
        );
        let resp = self
            .client
            .delete(&url)
            .headers(self.headers())
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "CLEAR_CHAT_QUEUE_FAILED",
                format!("Failed to clear chat queue ({status}): {text}"),
            ));
        }
        Ok(())
    }

    pub async fn delete_queued_chat_item(
        &self,
        session_id: &str,
        item_id: &str,
    ) -> Result<bool, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/queue/{}",
            self.base_url,
            path_segment(session_id),
            path_segment(item_id)
        );
        let resp = self
            .client
            .delete(&url)
            .headers(self.headers())
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "DELETE_QUEUED_CHAT_ITEM_FAILED",
                format!("Failed to delete queued chat item ({status}): {text}"),
            ));
        }
        #[derive(serde::Deserialize)]
        struct Removal {
            deleted: bool,
        }
        Ok(resp.json::<Removal>().await?.deleted)
    }

    pub async fn update_queued_chat_item(
        &self,
        session_id: &str,
        item_id: &str,
        prompt: &str,
    ) -> Result<ChatQueuedItemDto, BridgeError> {
        let url = format!(
            "{}/api/chat/sessions/{}/queue/{}",
            self.base_url,
            path_segment(session_id),
            path_segment(item_id)
        );
        let resp = self
            .client
            .put(&url)
            .headers(self.headers())
            .json(&serde_json::json!({ "prompt": prompt }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(BridgeError::new(
                "UPDATE_QUEUED_CHAT_ITEM_FAILED",
                format!("Failed to update queued chat item ({status}): {text}"),
            ));
        }
        Ok(resp.json().await?)
    }
}

impl TendrilClient {
    pub async fn manager_private_input(
        &self,
        id: &str,
        request: serde_json::Value,
    ) -> Result<Vec<String>, BridgeError> {
        let failed = || BridgeError::new("PRIVATE_INPUT_FAILED", "Private request unavailable");
        let url = reqwest::Url::parse(&format!(
            "{}/api/chat/sessions/{}/private-input", self.base_url, path_segment(id)
        )).map_err(|_| failed())?;
        if url.scheme() != "https" && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
            return Err(failed());
        }
        // Never redirect a credential, replay it on failure or surface a server error body.
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(15))
            .build().map_err(|_| failed())?;
        let response = client.post(url).headers(self.headers()).json(&request)
            .send().await.map_err(|_| failed())?;
        if !response.status().is_success() {
            return Err(failed());
        }
        response.json().await.map_err(|_| failed())
    }
}
