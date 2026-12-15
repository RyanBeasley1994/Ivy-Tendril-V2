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

## 2. Decisions in context

Show one compact activity block per turn. Display the current tool and a count, with the actual calls available on expansion. Keep the manager's answer separate. Use a question card for choices, let the operator change a selection before submission, and persist the answer in its original thread. Suggested actions prepare editable replies. Only Send starts work.

## 3. Evidence

Open captures on demand from the conversation. Start on screenshots and offer recordings in the same window. Include the step, observed outcome and related work. Keep selection stable across refreshes. Escape goes back one level. Use test data and exclude secrets and personal details.

## 4. Running projects

Open Chief of Staff in Projects to review the inbox, choose projects for a run and read the latest briefing. Daily runs are opt-in. The schedule stores a fixed UTC offset, so check the time after a daylight saving change. Cancelling queued work leaves running managers alone. Review interrupted assignments before submitting them again.

Open Operations in a project to inspect job activity, pull request checks, deployments and containers. The spending limit applies to recorded mission costs. It can pause new work between jobs. A running job can exceed the limit, and chats and independent workers can incur separate charges.

Create a checkpoint on a clean, idle checkout. Restoring opens a new branch at the saved commit and preserves the original branch. A checkpoint does not capture uncommitted files or external services.

In the evidence viewer, choose a reference screenshot to compare two captures side by side or highlight changed pixels. Different viewport sizes, timestamps and animations can produce differences even if the underlying feature works.

## 5. Reconnecting

Forge keeps a local preview of up to six messages per conversation for up to 15 recent conversations. Previews expire after seven days and may contain project information. They are read-only until the live conversation loads. A transient failure listing conversations triggers a second request on a fresh connection. Background retries back off to one minute. The retry applies to reads only.

## Acceptance checks

Test narrow and wide screens, keyboard access, light and dark themes, reduced motion, parallel workers, a blocked job, an unanswered question, a changed selection, a failed capture and a reconnect. Never infer progress percentages or success from elapsed time or a worker disappearing.
