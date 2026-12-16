# Manager workspace design

A project owner returning after an hour should see what needs a decision, which workers are active, and what they verified without switching conversations.

## 1. One conversation with live work

Use a compact conversation picker with a separate new conversation button. Preserve each thread's drafts, worker routing and history. Keep the project activity drawing above the conversation and label it as project-wide. Limit it to roughly a quarter of the viewport and allow collapse. Keep the composer visible.

```text
Main conversation ▾                         +   −
Project work     3    1 waiting       Screenshots
├─ ◇ Search suggestions                 Approval
│    Choose the scope before work starts
├─ ◌ Checkout redesign                   Running
│    Codex · Payment form → Mobile validation
│    ●────────◉────────○                 1/3
└─ ◌ Check browser layout                 Worker
     task/mobile-layout
```

Start with decisions, then current work. A rotating arc means a task is running. A clock means queued. A stationary amber marker means work needs attention. Keep text labels for every state. Click a row to inspect its mission, job or worker. Keep the project settings and history available outside the conversation.

### Give a manager a secret

Choose **+ → Give secret** in a manager conversation. Put the credential in the masked field. The instruction is visible in chat. Use **Use once** for a single request or choose **Save new**, supply a non-sensitive label, and save. Select a saved label to use it or remove it with the trash button. Saved values live in server memory until removed, the conversation is deleted, or the daemon restarts. Removal does not recall a value from a running process.

Use **Run with** to choose this manager or one of its finished worker tasks whose checkout is still available. A worker receives the instruction in its own conversation and returns its report to the manager. Only the selected request receives `FORGE_PRIVATE_INPUT`. A busy manager cannot queue a secret. Scheduled turns, workers and follow-ups do not automatically receive it. The app uses HTTPS for remote requests. Forge suppresses the private turn's tool stream and replaces exact copies of the value in the final response. The agent process and its child tools have access to the value. Use trusted tools and narrowly scoped credentials, as encoded output, third-party logs and external agent histories are outside this protection.

## 2. Decisions in context

Show one compact activity block per turn. Display the current tool and a count, with the actual calls available on expansion. Keep the manager's answer separate. Use a question card for choices, let the operator change a selection before submission, and persist the answer in its original thread. Suggested actions prepare editable replies. Only Send starts work.

## 3. Evidence

Open captures on demand from the conversation. Start on screenshots and offer recordings in the same window. Include the step, observed outcome and related work. Keep selection stable across refreshes. Escape goes back one level. Use test data and exclude secrets and personal details.

For remote previews, add the exact public hostname (without scheme or port) to `security.allowedHosts` in the daemon's config. Restart the desktop app to clear any cached preview refusals.

The server checks worker screenshots and recordings in `Projects/<project>/TaskEvidence/<task>/Artifacts` on startup and daily. It removes media older than 30 days once the task has been finished for 30 days. If checkout cleanup already removed the task record, the file's modification time determines expiry. Active tasks, plan evidence, and other files are preserved.

## 4. Running projects

Open Chief of Staff in Projects to review the inbox, choose projects for a run and read the latest briefing. Daily runs are opt-in. The schedule stores a fixed UTC offset, so check the time after a daylight saving change. Cancelling queued work leaves running managers alone. Review interrupted assignments before submitting them again.

Open Operations in a project to inspect job activity, pull request checks, deployments and containers. The spending limit applies to recorded mission costs. It can pause new work between jobs. A running job can exceed the limit, and chats and independent workers can incur separate charges.

Create a checkpoint on a clean, idle checkout. Restoring opens a new branch at the saved commit and preserves the original branch. A checkpoint does not capture uncommitted files or external services.

In the evidence viewer, choose a reference screenshot to compare two captures side by side or highlight changed pixels. Different viewport sizes, timestamps and animations can produce differences even if the underlying feature works.

## 5. Reconnecting

Forge keeps a local preview of up to six messages per conversation for up to 15 recent conversations. Previews expire after seven days and may contain project information. They are read-only until the live conversation loads. A transient failure listing conversations triggers a second request on a fresh connection. Background retries back off to one minute. The retry applies to reads only.

## 6. Global manager

Select Global chat below Support and Insights in the sidebar, or press Command+K and search for Global chat. Select the Projects heading for the overview and Chief of Staff. The same conversation opens each time on this Forge server. The server and its agent CLI must both include the global manager update. If the server is older, use Back to projects to reach the existing managers.

Ask which projects have blockers, where a decision was recorded, or which manager owns a change. The global manager gets a project roster and can search across project memory. It can inspect a selected project's memory index, individual notes, two recent visible replies per open manager conversation, recent activity and assignment reports. Retrieved information enters the global conversation's model context. Avoid storing credentials in memory.

In Global chat, ask “What’s waiting in Support?” or “Read ticket 42 and draft a reply.” Global can search the latest 100 tickets by subject, ID, partner, status or assigned project. It can read a conversation in pages of 20 messages, including private team notes. Individual messages longer than 2,000 characters are marked as truncated. Retrieved text enters the manager’s model context. Review drafts and send replies from Support.

To delegate, say “Hand ticket 42 to the Web manager to investigate, fix it and reply.” Global should ask if the ticket or project is unclear. The default handoff is investigation only. Specify a fix, a partner reply, or both to request those actions. The manager gets a dedicated conversation on that ticket. An explicit follow-up reuses the same manager. Opening a handoff moves pending or open tickets to In Progress when Operations accepts the status update. A handoff receipt confirms assignment only. Check the ticket for findings and pending approvals.

Global chat on Codex and Claude uses the server's `tendril mcp --global-manager` connection for manager lookups, Support reads and handoffs. Reads leave unread receipts unchanged. This connection has no direct partner messaging, closure, or deployment tool. The repo manager is instructed to follow normal triage and reply approvals. Update both the daemon and its CLI together. Regular MCP clients keep their existing tool list.

For a task, describe the outcome and constraints. The manager is instructed to ask when the target is unclear. It can route an assignment into the existing Chief of Staff queue. Expand Recent assignments to see the latest six orders across projects and open the relevant project. A report records what the manager said. Verify the outcome before treating the task as complete.

## 7. Speaking and steering

In the Mac app, open Global chat and choose Voice mode. Allow microphone and speech recognition access. British English dictation runs on this Mac. The local Apple Intelligence model can answer short conversational questions with no tools. Local exchanges are temporary. If the model is unavailable, you can still say “Ask Global” followed by your question.

For hands-free access, turn on **Hey Forge** in Global chat. This setting persists on this Mac and keeps the microphone active while Forge runs. The sidebar shows when Forge is listening for the phrase. Wake detection runs on device. Forge discards words before the phrase. Anyone within microphone range can trigger it.

Say “Hey Forge, check my pull requests” or say “Hey Forge” and wait for “Yes?” before speaking. Greetings and general conversation stay local, including your first sentence. Say “Ask Global” to explicitly route a request to the manager. Escape or End voice returns to standby. Say “Stop listening” during a conversation or switch off Hey Forge to disable standby.

Project requests go to the full Global chat, which can use its existing project tools. Forge waits for 1.5 seconds of quiet and a stable transcript, or 2.6 seconds after words that suggest you are still speaking. You can keep talking while the manager works. Say “Steer” followed by an update to interrupt a running reply. On devices with echo cancellation, speak over a reply to cut in, or say “Stop” to silence it. This stops playback while any manager work continues. Skip reply also resumes listening. Escape or End voice stops voice mode and discards local context. Ending voice mode leaves submitted work running and its reply available in Global chat.

Forge requests Siri British Voice 4 (`en-GB-D`) through the private macOS SiriTTSService framework. Apple may change this interface in a macOS update. If the service is unavailable or rejects playback, Forge switches to the system British English voice for the rest of the app session. The voice indicator updates when listening resumes.

In chat, Enter interrupts a running reply and sends the new message in the same conversation. This does not roll back completed actions or cancel separately running workers. Use Command+Enter on Mac or Ctrl+Enter elsewhere to queue explicitly. Shift+Enter inserts a line break.

## 8. Pull request scope

Keep one feature or fix per pull request, regardless of line count. Include the tests, migrations and documentation that deliver it. Give unrelated changes their own plans or missions. A new mission groups all its milestones into one pull request per affected repository. Existing stacked missions keep their recorded branches and pull requests.

## Acceptance checks

Test narrow and wide screens, keyboard access, light and dark themes, reduced motion, parallel workers, a blocked job, an unanswered question, a changed selection, a failed capture and a reconnect. Never infer progress percentages or success from elapsed time or a worker disappearing.
