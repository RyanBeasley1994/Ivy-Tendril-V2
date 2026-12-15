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

## 4. Next iteration

Keep a short history of completed work under its originating message once the daemon provides a persistent parent message ID. Add before and after comparisons for captures of the same checkpoint. Consider replacing the project detail menu with contextual drawers after confirming every existing destination, keyboard shortcut and deep link still works.

## Acceptance checks

Test narrow and wide screens, keyboard access, light and dark themes, reduced motion, parallel workers, a blocked job, an unanswered question, a changed selection, a failed capture and a reconnect. Never infer progress percentages or success from elapsed time or a worker disappearing.
