//! The turn loop: building the launch, streaming the agent's output into the live buffers, flushing
//! them over the stored message, and dequeuing whatever was queued behind the turn.

use super::events::ChatEvent;
use super::manager::{ChatExecutionManager, ChatTurnOptions, LiveTurn};
use super::outcome::{compose_turn_content, TurnOutcome, STDERR_TAIL_LINES};
use super::prompt::is_event_role;
use super::streaming::{final_reply, next_text_delta};
use super::titles::is_default_chat_title;
use crate::agents::eventwire::EventWireNormalizer;
use crate::agents::providers::AgentLaunchConfig;
use crate::agents::reconcile::build_missing_result_lines;
use crate::agents::runner::{run_agent_process, AgentOutputEvent};
use crate::chat::models::ChatMessage;
use crate::chat::storage::{sanitize_title, save_session};
use crate::error::{Result, TendrilError};
use chrono::Utc;
use regex::Regex;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

impl ChatExecutionManager {
    // Execution Turn
    pub async fn start_session_turn(
        self: &Arc<Self>,
        session_id: &str,
        user_prompt: &str,
        options: ChatTurnOptions,
    ) -> Result<()> {
        self.start_turn_inner(session_id, user_prompt, options, None).await
    }

    /// Never put the value into ChatTurnOptions, queued messages or serializable launch configs.
    pub async fn start_private_manager_turn(
        self: &Arc<Self>,
        session_id: &str,
        instruction: &str,
        value: String,
    ) -> Result<()> {
        if !crate::chat::manager_brief::is_manager_session(session_id) {
            return Err(TendrilError::Chat("Invalid manager".into()));
        }
        self.start_private_turn(session_id, instruction, value, None).await
    }

    /// The server resolves the worker from the owning manager and task registry.
    pub async fn start_private_worker_turn(
        self: &Arc<Self>, session_id: &str, instruction: &str, value: String,
        directory: std::path::PathBuf,
    ) -> Result<()> {
        self.start_private_turn(session_id, instruction, value, Some(directory)).await
    }

    async fn start_private_turn(
        self: &Arc<Self>, session_id: &str, instruction: &str, value: String,
        working_directory: Option<std::path::PathBuf>,
    ) -> Result<()> {
        if value.trim().is_empty() || value.len() > 16384 || value.contains('\0')
            || instruction.trim().is_empty() || instruction.len() > 4000 || instruction.contains(&value)
        {
            return Err(TendrilError::Chat("Invalid private request".into()));
        }
        self.start_turn_inner(session_id, instruction, ChatTurnOptions { working_directory, ..Default::default() }, Some(value)).await
    }

    async fn start_turn_inner(
        self: &Arc<Self>,
        session_id: &str,
        user_prompt: &str,
        options: ChatTurnOptions,
        mut private_input: Option<String>,
    ) -> Result<()> {
        if self.is_generating(session_id).await {
            return Err(TendrilError::Chat(format!(
                "Session '{}' is already generating",
                session_id
            )));
        }

        let mut session = self.get_session(session_id).await?;
        let now = Utc::now();

        // Snapshotted before this turn's own messages are appended: the agent prompt replays the
        // conversation *so far*, exactly as `ChatExecutionService` builds it, and the current
        // request is added separately below.
        let history_before = session.messages.iter().map(ChatMessage::without_stream).collect::<Vec<_>>();

        let role = options.role.clone().unwrap_or_else(|| "user".to_string());
        let is_event = is_event_role(&role);

        // If title is still default, write a synchronous snippet immediately (so the sidebar
        // never flashes "New Chat") and remember it so the naming task below can tell an
        // auto-generated title apart from a user rename that lands during its 30s budget.
        //
        // Only a *user* turn may name a session, which is V1's `isFirstUserMessage`. An injected job
        // event arriving before the user has said anything would otherwise become the session's name —
        // a chat called "[System Event] Pull request for plan …".
        let mut auto_title_snippet: Option<String> = None;
        if private_input.is_none() && !is_event && is_default_chat_title(&session.title) && !user_prompt.trim().is_empty() {
            let snippet: String = user_prompt.trim().chars().take(40).collect();
            let snippet = sanitize_title(&snippet);
            session.title = snippet.clone();
            auto_title_snippet = Some(snippet);
        }

        // Add user message
        let user_msg = ChatMessage {
            id: Uuid::new_v4().to_string(),
            // An injected event is stored as `system`, so the thread renders it as a one-line timeline
            // note rather than as something the user said (`ChatMessageRow`'s `formatSystemEvent`).
            role: role.clone(),
            content: user_prompt.to_string(),
            timestamp: now,
            agent_id: None,
            model_id: None,
            raw_stream: None,
            effort: None,
        };
        session.messages.push(user_msg.clone());

        // Add stub assistant message
        let assistant_msg_id = Uuid::new_v4().to_string();
        let agent_to_use = options
            .agent_id
            .clone()
            .unwrap_or_else(|| session.agent_id.clone());
        let model_to_use = options
            .model_id
            .clone()
            .unwrap_or_else(|| session.model_id.clone());
        let effort_to_use = options.effort.clone().or_else(|| session.effort.clone());
        let working_dir_for_naming = options
            .working_directory
            .clone()
            .unwrap_or_else(|| self.tendril_home.clone());

        let assistant_msg = ChatMessage {
            id: assistant_msg_id.clone(),
            role: "assistant".to_string(),
            content: String::new(),
            timestamp: Utc::now(),
            agent_id: Some(agent_to_use.clone()),
            model_id: Some(model_to_use.clone()),
            raw_stream: Some(String::new()),
            effort: effort_to_use.clone(),
        };
        session.messages.push(assistant_msg.clone());
        session.updated_at = Utc::now();

        // Save session state to disk and cache
        save_session(&self.tendril_home, &session)?;
        self.sessions
            .write()
            .await
            .insert(session_id.to_string(), session);

        // Mark as generating
        self.generating_sessions
            .write()
            .await
            .insert(session_id.to_string());

        // Emit events
        let _ = self.event_tx.send(ChatEvent::GeneratingState {
            session_id: session_id.to_string(),
            is_generating: true,
        });
        let _ = self.event_tx.send(ChatEvent::MessageAdded {
            session_id: session_id.to_string(),
            message: user_msg,
        });
        let _ = self.event_tx.send(ChatEvent::MessageAdded {
            session_id: session_id.to_string(),
            message: assistant_msg,
        });

        // Set up cancellation channel
        let (cancel_tx, cancel_rx) = watch::channel(false);
        self.active_cancellations
            .lock()
            .await
            .insert(session_id.to_string(), cancel_tx);

        let agent_to_use_clone = agent_to_use.clone();
        let session_model = model_to_use.clone();
        let session_effort = effort_to_use.clone();
        let mgr = Arc::clone(self);
        let s_id = session_id.to_string();
        let persist_interval = self.persist_interval;
        let initial_prompt = user_prompt.to_string();
        let initial_assistant_msg_id = assistant_msg_id.clone();

        // Spawn async runner task. The turn runs inside `catch_unwind` so that however it ends, a panic
        // included, the session leaves the generating set: otherwise one panic left a manager
        // "working" for good, on the server and in every app, and queued every later message behind
        // a turn that was no longer running.
        let guard_mgr = Arc::clone(&mgr);
        let guard_id = s_id.clone();
        tokio::spawn(async move {
          let body = async move {
            let mut current_prompt = initial_prompt;
            // Only the turn that was injected is an event: a prompt dequeued afterwards is the user's.
            let mut current_role = role;
            let mut current_history = history_before;
            let mut current_assistant_msg_id = initial_assistant_msg_id;
            let current_options = options;
            let mut is_first_turn = true;
            // Anchored on the CLI's own confirmation (`StartOutcome::render`) and nothing else, which
            // is V1's `JobStartedRegex` rule. It used to also match `tendril job start <type> <next
            // token>`, i.e. the *command* rather than its result — so it captured whatever followed the
            // job type: `--chat-session` and `--description` for a `CreatePlan`, and the plan id for an
            // `ExecutePlan`. Each of those was recorded as a spawned job, resolved against no real job,
            // and then silently dropped by the header, which is why the header stayed empty.
            let job_regex = Regex::new(r"(?i)\bjob started:\s*(?:id\s+)?([0-9a-zA-Z_-]+)").ok();

            loop {
                // Only this run. A queued follow-up, patrol or retry must never inherit it.
                let private = private_input.take();
                let this_cancel_rx = if is_first_turn {
                    is_first_turn = false;
                    cancel_rx.clone()
                } else {
                    let (new_cancel_tx, new_cancel_rx) = watch::channel(false);
                    mgr.active_cancellations
                        .lock()
                        .await
                        .insert(s_id.clone(), new_cancel_tx);
                    new_cancel_rx
                };

                // No `session_id`: it renders as `claude --session-id <uuid>`, and Claude Code
                // refuses an id it has already opened ("Error: Session ID <uuid> is already in
                // use."), so reusing the chat session's id killed every turn after the first —
                // on stderr, which is not part of the response stream, so the turn surfaced as a
                // response that never arrived. V1's chat launch leaves `SessionId` unset for the
                // same reason and carries the conversation in the prompt instead
                // (`AgentLaunchHelper.PrepareResolutionContext`). The chat session's id still
                // reaches the agent, as the environment variable V1 sets, so `tendril job start
                // --chat-session $TENDRIL_CHAT_SESSION_ID` keeps working.
                // A chat attached to a plan opens on that plan: briefed on it (and its mission), and
                // running in its worktree rather than in Tendril's home. Re-read every turn, so a
                // retry or a newly recorded check is in the next answer.
                let plan_folder = mgr
                    .sessions
                    .read()
                    .await
                    .get(&s_id)
                    .and_then(|s| s.plan_folder_name.clone());
                let plan_context = match plan_folder {
                    Some(folder) => {
                        let home = mgr.tendril_home.clone();
                        tokio::task::spawn_blocking(move || {
                            super::plan_context::plan_chat_context(&home, &folder)
                        })
                        .await
                        .ok()
                        .flatten()
                    }
                    None => None,
                };
                // A manager is told where its project stands, so it does not spend its first tool calls
                // finding out.
                // A plain chat (`crate::chat::plain`) is a manager tab run as bare Claude Code: no briefing,
                // snapshot, framing or tool guard, in the project's checkout.
                let plain_dir = crate::chat::plain::directory(&mgr.tendril_home, &s_id);
                let (manager_state, unsandboxed) = if super::super::manager_brief::is_manager_session(&s_id) && plain_dir.is_none() {
                    let (home, id, query) = (mgr.tendril_home.clone(), s_id.clone(), current_prompt.clone());
                    tokio::task::spawn_blocking(move || crate::chat::manager_snapshot::turn_context(&home, &id, &query))
                        .await
                        .unwrap_or_default()
                } else {
                    (None, false)
                };
                // The agent this turn really starts on: the session's, unless that agent is rate limited
                // right now and a fallback can cover for it. The session itself is not changed, so the
                // turn after the limit resets is back on the agent the operator chose.
                // The session's own model and effort when the turn names none: a turn the daemon
                // starts (an event, a manager's wake) names nothing, and would otherwise run on the
                // agent's default model instead of the one the session was set to.
                let planned_engine = crate::missions::model::RoleAgent {
                    agent: agent_to_use_clone.clone(),
                    model: Some(session_model.clone()).filter(|m| !m.is_empty() && m != "default"),
                    effort: session_effort.clone(),
                };
                let fallbacks = crate::agents::project_engine::GlobalEngine::load(&mgr.tendril_home).fallbacks;
                let used = crate::agents::cooldown::resolve(&fallbacks, Some(&planned_engine), &agent_to_use_clone, Utc::now())
                    .unwrap_or_else(|| planned_engine.clone());
                // A manager on Claude lives in one Claude Code session: opened on its first turn, resumed
                // with only what is new on every turn after (`crate::chat::agent_session`). Its briefing
                // rides along as system prompt each time, so it is never part of what gets compacted and
                // a changed briefing takes effect at once. On any other agent, and for every other chat,
                // the conversation is replayed in the prompt as before.
                let is_manager = super::super::manager_brief::is_manager_session(&s_id);
                let turn_directory = current_options
                    .working_directory
                    .clone()
                    .or_else(|| plan_context.as_ref().and_then(|c| c.working_directory.clone()))
                    .or_else(|| plain_dir.clone())
                    .unwrap_or_else(|| mgr.tendril_home.clone());
                let is_task_worker = !is_manager && crate::chat::agent_session::is_task_worker(&mgr.tendril_home, &s_id);
                let is_claude = used.agent.eq_ignore_ascii_case("claude");
                let is_codex = used.agent.eq_ignore_ascii_case("codex");
                // Claude and Codex managers and task workers live in one agent session the same way.
                let lives_in_one_session = private.is_none() && (is_manager || is_task_worker) && (is_claude || is_codex);
                let briefing_text = current_history
                    .iter()
                    .find(|m| m.role == "system" && super::super::manager_brief::is_briefing(&m.content))
                    .map(|m| m.content.clone())
                    .filter(|_| lives_in_one_session);
                // Only Claude takes the briefing as a system prompt; a Codex thread holds it in its
                // first prompt, so a changed briefing is what ends a Codex thread.
                let briefing = briefing_text.clone().filter(|_| is_claude);
                let briefing_fingerprint = briefing_text.as_deref().map(crate::chat::agent_session::briefing_key);
                let resumed = if lives_in_one_session {
                    crate::chat::agent_session::get(&mgr.tendril_home, &s_id)
                        .filter(|a| a.directory == turn_directory.to_string_lossy())
                        .filter(|a| !is_codex || a.briefing == briefing_fingerprint)
                } else {
                    None
                };
                let opened = (is_claude && lives_in_one_session && resumed.is_none()).then(|| Uuid::new_v4().to_string());
                let filtered: Vec<ChatMessage>;
                let replayed: &[ChatMessage] = match (&resumed, &briefing) {
                    // Resumed: Claude Code already holds the conversation.
                    (Some(_), _) => &[],
                    // Opening: the latest messages once, so a new session picks up where the last left off.
                    (None, Some(b)) if is_claude => {
                        filtered = current_history.iter().filter(|m| &m.content != b).cloned().collect();
                        &filtered
                    }
                    (None, _) => &current_history,
                };
                // A fresh manager session opens with the handover its last one wrote, until one has run.
                let handover = (is_manager && plain_dir.is_none() && resumed.is_none())
                    .then(|| crate::chat::agent_session::handover(&mgr.tendril_home, &s_id))
                    .flatten();
                let state_text: Option<String> = match (&handover, manager_state.as_deref()) {
                    (Some(h), Some(state)) => Some(format!("{}{state}", crate::chat::agent_session::handover_section(h))),
                    (Some(h), None) => Some(crate::chat::agent_session::handover_section(h)),
                    (None, state) => state.map(str::to_string),
                };
                let mut built_prompt = if plain_dir.is_some() {
                    crate::chat::plain::prompt(replayed, &current_prompt)
                } else {
                    super::prompt::build_chat_agent_prompt_with_state(
                        replayed,
                        &current_prompt,
                        &s_id,
                        &current_role,
                        &mgr.spawned_jobs(&s_id).await,
                        state_text.as_deref(),
                    )
                };
                if private.is_some() {
                    built_prompt.push_str("\nA one-use credential is available in the environment variable FORGE_PRIVATE_INPUT for this request only. Use it only for the requested operation via an environment reference. Never print, log, store, quote or forward its value. Avoid verbose output and command arguments containing the value. Do not delegate the credential. If unavailable, report that without requesting it in chat.");
                }
                let mut session_arguments: Vec<String> = Vec::new();
                if s_id == crate::chat::manager_brief::GLOBAL_MANAGER {
                    session_arguments.extend(crate::mcp::global::launch_args(&mgr.tendril_home, &used.agent));
                }
                if let Some(b) = &briefing {
                    session_arguments.extend(["--append-system-prompt".to_string(), b.clone()]);
                }
                if let Some(a) = resumed.as_ref().filter(|_| is_claude) {
                    session_arguments.extend(["--resume".to_string(), a.id.clone()]);
                }
                let mut agent_session_id = resumed.as_ref().map(|a| a.id.clone()).or_else(|| opened.clone());
                // The largest context any request of this turn carried; past the cap, the session is
                // retired after the turn (see `agent_session::MAX_CONTEXT_TOKENS`).
                let mut context_tokens: u64 = 0;

                let launch_config = AgentLaunchConfig {
                    session_id: opened.clone(),
                    resume_session: resumed.as_ref().filter(|_| is_codex).map(|a| a.id.clone()),
                    extra_arguments: session_arguments,
                    prompt: match &plan_context {
                        Some(ctx) => format!("{}{}", ctx.briefing, built_prompt),
                        None => built_prompt,
                    },
                    working_directory: turn_directory.clone(),
                    model: used.model.clone(),
                    effort: used.effort.clone(),
                    environment_variables: HashMap::from([(
                        "TENDRIL_CHAT_SESSION_ID".to_string(),
                        s_id.clone(),
                    )]),
                    // A project manager runs with the same access as any agent: it is told to delegate
                    // engineering in its briefing, but a tool limit must never be what stops it. The
                    // operator can still make the agent harness refuse everything but delegating and
                    // looking by creating `<TENDRIL_HOME>/manager-guard.on`.
                    allowed_tools: if super::super::manager_brief::is_manager_session(&s_id)
                        && plain_dir.is_none()
                        && mgr.tendril_home.join("manager-guard.on").exists()
                    {
                        super::super::manager_brief::manager_allowed_tools()
                    } else {
                        Vec::new()
                    },
                    sandbox_mode: unsandboxed.then(|| "Disabled".to_string()),
                    ..Default::default()
                };

                let mut spec = (mgr.spec_builder)(&used.agent, &launch_config);
                if let Some(value) = &private {
                    spec.environment.insert("FORGE_PRIVATE_INPUT".into(), value.clone());
                }
                let (line_tx, mut line_rx) =
                    tokio::sync::mpsc::unbounded_channel::<AgentOutputEvent>();

                let run_handle = tokio::spawn(async move {
                    run_agent_process(
                        spec,
                        move |evt| {
                            let _ = line_tx.send(evt);
                        },
                        |_pid| {},
                        this_cancel_rx,
                        None,
                    )
                    .await
                });

                // Shared rather than task-local so `apply_answers` can reach them: an answer to a
                // question the agent asked mid-turn has to land in the buffers the flushes below
                // are composed from, or the next flush writes the unanswered block back over it.
                let live = Arc::new(Mutex::new(LiveTurn {
                    message_id: current_assistant_msg_id.clone(),
                    text: String::new(),
                    lines: Vec::new(),
                }));
                if private.is_none() {
                    mgr.live_turns.lock().await.insert(s_id.clone(), Arc::clone(&live));
                }

                let mut stderr_tail: Vec<String> = Vec::new();
                // One per run: Antigravity identifies a tool step by `step_index`, so tying its
                // `ACTIVE` and `DONE` halves together is state that lives for the length of the turn.
                let mut normalizer = EventWireNormalizer::new();
                let mut is_dirty = false;
                let mut persist_ticker = tokio::time::interval(persist_interval);
                persist_ticker.tick().await; // consume initial tick

                loop {
                    tokio::select! {
                        opt_evt = line_rx.recv() => {
                            match opt_evt {
                                Some(evt) => {
                                    // Buffer privately until the final answer can be redacted as a
                                    // whole. No raw tools, stderr, partial deltas or live snapshots.
                                    if private.is_some() {
                                        if !evt.is_stderr {
                                            let mut buf = live.lock().await;
                                            for line in normalizer.normalize(&evt.raw_line, false) {
                                                if let Some(delta) = next_text_delta(&buf.text, &line) {
                                                    buf.text.push_str(&delta);
                                                }
                                                buf.lines.push(line);
                                            }
                                        }
                                        continue;
                                    }
                                    // Where a CLI writes its own refusals ("Session ID … is
                                    // already in use", an auth failure, an unknown flag). Kept so
                                    // a turn that produced no response can say why instead of
                                    // reporting that no reason was found.
                                    if evt.is_stderr {
                                        let text = evt.raw_line.trim();
                                        if !text.is_empty() {
                                            if stderr_tail.len() == STDERR_TAIL_LINES {
                                                stderr_tail.remove(0);
                                            }
                                            stderr_tail.push(text.to_string());
                                        }
                                    }

                                    if lives_in_one_session && !evt.is_stderr {
                                        if let Some(id) = crate::chat::agent_session::session_id_in(&evt.raw_line) {
                                            agent_session_id = Some(id);
                                        }
                                        if let Some(tokens) = crate::chat::agent_session::context_tokens_in(&evt.raw_line) {
                                            context_tokens = context_tokens.max(tokens);
                                        }
                                    }

                                    // Check for spawned job IDs
                                    if let Some(ref re) = job_regex {
                                        if let Some(caps) = re.captures(&evt.raw_line) {
                                            if let Some(m) = caps.get(1) {
                                                let job_id = m.as_str().to_string();
                                                // Written to disk here rather than left for the turn's
                                                // final save: `list_sessions` reloads this map from disk,
                                                // and the app calls it whenever the chat view mounts, so
                                                // an id held only in memory was lost by any session list
                                                // that landed mid-turn — and then written back out empty.
                                                let saved = {
                                                    let mut sessions_map = mgr.sessions.write().await;
                                                    match sessions_map.get_mut(&s_id) {
                                                        Some(s) if !s.spawned_job_ids.contains(&job_id) => {
                                                            s.spawned_job_ids.push(job_id.clone());
                                                            Some(s.clone())
                                                        }
                                                        _ => None,
                                                    }
                                                };
                                                if let Some(session) = saved {
                                                    let _ = crate::chat::storage::save_session(
                                                        &mgr.tendril_home,
                                                        &session,
                                                    );
                                                    let _ = mgr.event_tx.send(ChatEvent::JobSpawned {
                                                        session_id: s_id.clone(),
                                                        job_id,
                                                    });
                                                }
                                            }
                                        }
                                    }

                                    // The provider's line becomes one or more eventwire events, which
                                    // is the only shape `TurnActivity`/`AgentViewer` can render, and
                                    // the only place a turn's prose can be read from uniformly.
                                    //
                                    // Locked once for the whole batch: an answer arriving mid-batch
                                    // would otherwise see half of one provider line applied.
                                    let wire_lines = normalizer.normalize(&evt.raw_line, evt.is_stderr);
                                    let mut buf = live.lock().await;
                                    for wire_line in wire_lines {
                                        buf.lines.push(wire_line.clone());
                                        is_dirty = true;

                                        // Published per event so tool calls appear *while* the turn
                                        // runs, as V1's `StreamLineEmitted` does. Without this the
                                        // activity only existed on the message re-read at the end.
                                        let _ = mgr.event_tx.send(ChatEvent::StreamEvent {
                                            session_id: s_id.clone(),
                                            message_id: current_assistant_msg_id.clone(),
                                            line: wire_line.clone(),
                                        });

                                        if let Some(delta) = next_text_delta(&buf.text, &wire_line)
                                        {
                                            buf.text.push_str(&delta);
                                            let _ = mgr.event_tx.send(ChatEvent::StreamDelta {
                                                session_id: s_id.clone(),
                                                message_id: current_assistant_msg_id.clone(),
                                                delta,
                                            });
                                        }
                                    }
                                }
                                None => {
                                    break;
                                }
                            }
                        }
                        _ = persist_ticker.tick() => {
                            if is_dirty {
                                // Held across the write, not just the read: an answer that patched
                                // the buffer and saved the stored message in between would be
                                // undone by a snapshot taken before it. Nothing waits on this but
                                // `apply_answers` - the reader loop is this same task - so the cost
                                // is that a submission waits out one session save.
                                let buf = live.lock().await;
                                mgr.persist_in_flight_message(
                                    &s_id,
                                    &current_assistant_msg_id,
                                    &buf.text,
                                    &buf.lines,
                                )
                                .await;
                                is_dirty = false;
                            }
                        }
                    }
                }

                // The join result also tells us why the stream ended, so any tool_call that never
                // got a matching tool_result can be closed out with a reason-appropriate output
                // before the message is persisted. This runs only here, after the loop: the
                // periodic `persist_in_flight_message` tick above must never reconcile, since a
                // tool that is genuinely still running would get a fake result written over it.
                let outcome = TurnOutcome::from_run(run_handle.await, stderr_tail);
                let limit_message: Option<String>;
                let said_nothing: bool;
                // What a manager said once done, kept for the handover turn.
                let mut captured_reply = String::new();

                // The turn is over, so its buffer stops being live. The lock is held across the
                // whole handover - deregister, snapshot, write - because this is the one flush an
                // answer cannot be re-applied after: a patch that read the buffer just before the
                // snapshot and saved the stored message just after it would be overwritten here and
                // have nothing left to correct it. Blocked on the lock, that patch instead runs
                // afterwards, finds no live turn, and writes the answer into the final message.
                {
                    let buf = live.lock().await;
                    mgr.live_turns.lock().await.remove(&s_id);
                    said_nothing = buf.text.trim().is_empty();

                    let mut raw_stream_lines = buf.lines.clone();
                    raw_stream_lines.extend(build_missing_result_lines(
                        &raw_stream_lines,
                        outcome.synthetic_tool_output(),
                        true,
                    ));
                    limit_message = if private.is_some() { None } else { outcome.rate_limit_message(&raw_stream_lines) };

                    // Final message update & persistence
                    // A manager's reply is what it said once done, not its narration on the way.
                    let reply = if is_manager { final_reply(&buf.text, &buf.lines) } else { &buf.text };
                    if is_manager {
                        captured_reply = reply.to_string();
                    }
                    mgr.finalize_message(
                        &s_id,
                        &current_assistant_msg_id,
                        reply.to_string(),
                        raw_stream_lines,
                        &outcome,
                        private.as_deref(),
                    )
                    .await;
                }

                // Clean up active cancellation
                mgr.active_cancellations.lock().await.remove(&s_id);

                // Remember the session a manager's turn ran in. A turn that was cancelled, timed out or
                // rate limited leaves the session as good as it was, so it is kept. Two things forget
                // it: a turn on another agent, which leaves a gap the session knows nothing about, and a
                // resume that died by itself without a word, which means the session cannot be resumed
                // (cleaned up, moved, corrupted) and must not be tried again.
                if is_manager || is_task_worker {
                    let dead_resume = resumed.is_some()
                        && !outcome.is_success()
                        && outcome.ended_by_itself()
                        && said_nothing
                        && limit_message.is_none();
                    let outgrown = context_tokens > crate::chat::agent_session::MAX_CONTEXT_TOKENS;
                    // The turn that was asked for the handover: keep what it wrote, and end the session.
                    let compacting = is_manager && crate::chat::agent_session::is_compaction_prompt(&current_prompt);
                    if compacting && outcome.is_success() && !said_nothing {
                        crate::chat::agent_session::save_handover(&mgr.tendril_home, &s_id, &captured_reply);
                    }
                    // A manager that outgrew its context writes a handover first, in the session that holds
                    // everything; the turn after that opens the fresh one. Any other turn that outgrew it
                    // just starts over.
                    let ask_for_handover = outgrown && !compacting && is_manager && lives_in_one_session && !dead_resume && outcome.is_success();
                    if outgrown {
                        tracing::info!("manager {s_id}: context reached {context_tokens} tokens; {}", if ask_for_handover { "asking for a handover before a fresh session" } else { "the next turn opens a fresh session" });
                    }
                    if !lives_in_one_session || dead_resume || compacting || (outgrown && !ask_for_handover) {
                        crate::chat::agent_session::forget(&mgr.tendril_home, &s_id);
                    } else if let Some(id) = agent_session_id.take().filter(|_| outcome.is_success()) {
                        crate::chat::agent_session::set(
                            &mgr.tendril_home,
                            &s_id,
                            crate::chat::agent_session::AgentSession { id, directory: turn_directory.to_string_lossy().to_string(), briefing: briefing_fingerprint },
                        );
                        // The fresh session this handover was for has opened.
                        if handover.is_some() {
                            crate::chat::agent_session::clear_handover(&mgr.tendril_home, &s_id);
                        }
                    }
                    if ask_for_handover {
                        mgr.enqueue_message_first(
                            &s_id,
                            crate::chat::ChatQueuedItem {
                                id: Uuid::new_v4().to_string(),
                                prompt: crate::chat::agent_session::compaction_prompt(),
                                attachments: None,
                                created_at: Utc::now(),
                                role: Some("system".to_string()),
                            },
                        )
                        .await;
                    }
                    // Run the request a dead resume swallowed again: with the session forgotten, that
                    // opens a fresh one with the recent conversation replayed. Once only, because that
                    // attempt is not a resume.
                    if dead_resume {
                        mgr.enqueue_message_first(
                            &s_id,
                            crate::chat::ChatQueuedItem {
                                id: Uuid::new_v4().to_string(),
                                prompt: current_prompt.clone(),
                                attachments: None,
                                created_at: Utc::now(),
                                role: (current_role != "user").then(|| current_role.clone()),
                            },
                        )
                        .await;
                    }
                }

                // The agent hit a rate or usage limit: it sits out until the limit resets, and if a
                // fallback can cover for it the same request is run again straight away on that fallback.
                if let Some(message) = limit_message {
                    let now = Utc::now();
                    let recorded = crate::agents::cooldown::note_rate_limited(&used.agent, crate::missions::rate_limit::wait_for(&message, 3, now));
                    // One Claude account ran out and the other took over: run it again on that one.
                    let other_account = !recorded && crate::agents::claude_accounts::just_switched(now);
                    let cover = crate::agents::cooldown::resolve(&fallbacks, Some(&planned_engine), &agent_to_use_clone, now);
                    if other_account || cover.is_some_and(|c| !c.agent.eq_ignore_ascii_case(&used.agent)) {
                        mgr.enqueue_message_first(
                            &s_id,
                            crate::chat::ChatQueuedItem {
                                id: Uuid::new_v4().to_string(),
                                prompt: current_prompt.clone(),
                                attachments: None,
                                created_at: Utc::now(),
                                role: (current_role != "user").then(|| current_role.clone()),
                            },
                        )
                        .await;
                    }
                }

                // Check if there are queued messages to dequeue
                if let Some(mut next_item) = mgr.dequeue_message(&s_id).await {
                    // Events that piled up behind a manager's turn are handled together: three missions
                    // finishing while it was busy is one turn to react to, not three that each replay
                    // the conversation.
                    if super::super::manager_brief::is_manager_session(&s_id)
                        && next_item.role.as_deref().is_some_and(is_event_role)
                        && !crate::chat::agent_session::is_compaction_prompt(&next_item.prompt)
                    {
                        while let Some(more) = mgr.dequeue_event(&s_id).await {
                            next_item.prompt.push_str("\n\nAlso, while you were busy:\n");
                            next_item.prompt.push_str(&more.prompt);
                        }
                    }
                    current_prompt = next_item.prompt;
                    // Almost always the user's, but not necessarily: a job that finished while this turn
                    // was running is queued behind it as a `system` item, and replaying that as a user
                    // prompt is what made the agent answer the event rather than react to it.
                    current_role = next_item.role.unwrap_or_else(|| "user".to_string());
                    let next_a_id = Uuid::new_v4().to_string();
                    current_assistant_msg_id = next_a_id.clone();
                    let now = Utc::now();
                    let next_user_msg = ChatMessage {
                        id: Uuid::new_v4().to_string(),
                        role: current_role.clone(),
                        content: current_prompt.clone(),
                        timestamp: now,
                        agent_id: None,
                        model_id: None,
                        raw_stream: None,
                        effort: None,
                    };
                    let next_assistant_msg = ChatMessage {
                        id: next_a_id.clone(),
                        role: "assistant".to_string(),
                        content: String::new(),
                        timestamp: Utc::now(),
                        agent_id: Some(agent_to_use_clone.clone()),
                        model_id: current_options.model_id.clone(),
                        raw_stream: Some(String::new()),
                        effort: current_options.effort.clone(),
                    };

                    {
                        let mut sessions_map = mgr.sessions.write().await;
                        if let Some(s) = sessions_map.get_mut(&s_id) {
                            // The turn that just finished is part of the history this one replays,
                            // which is the only thing carrying the conversation forward now that a
                            // chat turn no longer reuses an agent session id.
                            current_history = s.messages.iter().map(ChatMessage::without_stream).collect();
                            s.messages.push(next_user_msg.clone());
                            s.messages.push(next_assistant_msg.clone());
                            s.updated_at = Utc::now();
                            let _ = save_session(&mgr.tendril_home, s);
                        }
                    }

                    let _ = mgr.event_tx.send(ChatEvent::MessageAdded {
                        session_id: s_id.clone(),
                        message: next_user_msg,
                    });
                    let _ = mgr.event_tx.send(ChatEvent::MessageAdded {
                        session_id: s_id.clone(),
                        message: next_assistant_msg,
                    });
                } else {
                    break;
                }
            }

          };
            if futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(body)).await.is_err() {
                tracing::error!("Chat turn for {guard_id} panicked; clearing its working state");
                guard_mgr.live_turns.lock().await.remove(&guard_id);
                guard_mgr.active_cancellations.lock().await.remove(&guard_id);
            }

            // Clean up generating state
            guard_mgr.generating_sessions.write().await.remove(&guard_id);
            let _ = guard_mgr.event_tx.send(ChatEvent::GeneratingState {
                session_id: guard_id.clone(),
                is_generating: false,
            });
        });

        // Spawn the title-naming task, independent of the turn's lifecycle above: it is bounded
        // by its own 30s timeout and is not reachable from `cancel_session`.
        if let Some(snippet) = auto_title_snippet {
            let mgr = Arc::clone(self);
            let s_id = session_id.to_string();
            let prompt_for_title = user_prompt.to_string();
            tokio::spawn(async move {
                mgr.generate_title(
                    &s_id,
                    &prompt_for_title,
                    &snippet,
                    &agent_to_use,
                    model_to_use,
                    working_dir_for_naming,
                )
                .await;
            });
        }

        Ok(())
    }

    async fn persist_in_flight_message(
        &self,
        session_id: &str,
        message_id: &str,
        content: &str,
        raw_lines: &[String],
    ) {
        let mut sessions_map = self.sessions.write().await;
        if let Some(s) = sessions_map.get_mut(session_id) {
            for m in &mut s.messages {
                if m.id == message_id {
                    m.content = content.to_string();
                    m.raw_stream = Some(raw_lines.join("\n"));
                    break;
                }
            }
            s.updated_at = Utc::now();
            let _ = save_session(&self.tendril_home, s);
        }
    }

    /// Persists the turn's final content and republishes the finished message.
    ///
    /// The content is composed by [`compose_turn_content`], so a turn is never an empty bubble and
    /// never claims that no failure reason was found when the process told us one.
    ///
    /// The finished message goes out as a [`ChatEvent::MessageAdded`] rather than as a synthetic
    /// `StreamDelta`. A delta is *appended* to whatever the client already has, so delivering the
    /// final text that way is only correct exactly once — and any client that had already seen the
    /// persisted content (or that received the frame twice) ended up rendering the same sentence
    /// twice. `MessageAdded` replaces the message by id, which is idempotent, and is the same
    /// "re-read the finished message" shape V1's `UpdateMessage` + `StreamUpdated` pair has.
    async fn finalize_message(
        &self,
        session_id: &str,
        message_id: &str,
        content: String,
        mut raw_lines: Vec<String>,
        outcome: &TurnOutcome,
        private: Option<&str>,
    ) {
        let mut final_content = compose_turn_content(&content, &raw_lines, outcome);
        if let Some(value) = private {
            raw_lines.clear();
            final_content = final_content.replace(value, "[redacted]");
        }

        let mut finalized: Option<ChatMessage> = None;
        {
            let mut sessions_map = self.sessions.write().await;
            if let Some(s) = sessions_map.get_mut(session_id) {
                for m in &mut s.messages {
                    if m.id == message_id {
                        m.content = final_content.clone();
                        m.raw_stream = Some(raw_lines.join("\n"));
                        finalized = Some(m.clone());
                        break;
                    }
                }
                s.updated_at = Utc::now();
                // A manager's conversation never ends, so it is trimmed after every turn.
                crate::chat::compaction::compact(&self.tendril_home, s);
                let _ = save_session(&self.tendril_home, s);
            }
        }

        if let Some(mut message) = finalized {
            // The raw stream is a whole run's worth of JSON and every subscriber re-reads the
            // session as soon as the turn ends anyway, so it is left off the broadcast frame.
            message.raw_stream = None;
            let _ = self.event_tx.send(ChatEvent::MessageAdded {
                session_id: session_id.to_string(),
                message,
            });
        }
    }
}
