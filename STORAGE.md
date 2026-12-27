# Storage and compact replies

The MCP server and hooks use a nonempty `CODEX_HOME` as the profile directory.
Otherwise they infer it from the installed plugin path
`<profile>/plugins/cache/<marketplace>/task-plan/<version>`. Other layouts use
`~/.codex`. Plans persist in `<profile>/task-plan/plans.sqlite` unless
`TASK_PLAN_DB` specifies another file or `:memory:`. A nonempty `CODEX_SQLITE_HOME`
overrides the profile directory only for `goals_1.sqlite` and `state_5.sqlite`.
Existing databases are not moved between profiles.
No earlier chat history is imported automatically. Plans already lost by an older
in-memory server cannot be recovered by this change.

Each tool operation reloads current state inside a SQLite transaction, commits
changes before acknowledging success, and rolls back failures. Multiple server
processes share the same store. Plan revisions, hierarchy, goal identity and terminal state survive restarts. Goal storage remains read-only.
An unreadable/corrupt database is an error, not permission to reset stored plans.

Review SubagentStart, SubagentStop and PostToolUse in Codex hook settings.
PostToolUse observes spawn_agent and followup_task. It resolves the exact
task path within the parent thread using read-only metadata in
`state_5.sqlite`. Ambiguous or missing matches leave manual tracking
available. No Engineering Kit installation is required.

Assign the canonical task_name to one active step. The first turn uses
SubagentStart. Follow-ups reuse the agent and advance the child turn ID on
SubagentStop. A stop updates the icon only. A different hook can still
continue the turn. Use a manual status without identifiers for interruptions
or missing events. Legacy agent_id assignments track the first turn only.
The store releases bindings on replacement, step closure and cancellation.
Unclaimed observations and duplicate-call keys expire after one hour.
Tracking stores identifiers, status and expiry without message contents.

Root plans store a chat ID independently of their goal link. Older roots whose
chat ID exists only in `goalLink.threadId` remain readable. The conversation panel
uses only the chat ID injected by Codex into MCP request metadata, selects that
chat's newest root, and never falls back to global plans. Completed and cancelled roots expire after 30 seconds.
The next cleanup removes each expired root and its descendants regardless of
publication or rendering acknowledgements. Mounted cards and tabs keep their
completed snapshot in memory. An explicitly published final card renders from
its conversation tool result.
Older active roots do not reappear when a newer root finishes or is cancelled.

The panel reads through MCP once per second while visible. A persistent store
generation and monotonic revision order snapshots across server processes.
Each chat's rendering confirmations are stored separately in `panel_receipts`.
These confirmations do not mutate plans or their revisions.

The existing visible-panel reads also refresh a short-lived presence lease in
`panel_presence`. `ensure_task_plan_panel` atomically reuses an inline card or an
in-progress opening. It never returns UI metadata. When a panel is missing it
returns a one-use token for `open_task_plan_panel`, which renders inline by
default; this keeps reuse responses
separate from the client's rendering session cache. A separate app-only menu
renderer keeps the native **План этого чата** entrypoint. Duplicate mounted
instances request closure of their own tab. Opening tokens and inline/tab
leases belong to a specific root within the host chat. Switching display modes
transfers the instance atomically. Teardown releases presence and a 15-second
expiry covers interrupted cleanup. A mounted view can still collect its own
completed snapshot during retention even if the chat already has a newer root.

When a fresh valid read confirms that a previously displayed plan has expired, been replaced,
or been cancelled, the panel requests closure of its own tab. An initially empty
panel, identity errors, and transient connection failures do not close the tab.

Create and get return full snapshots for context recovery.
Update returns a compact plan summary and the changed step; revise returns a summary
and newly allocated step IDs; cancel returns a summary. Use get when the complete
state is needed. `open_task_plan_panel` and the app-only `get_chat_task_plan` return
the current chat's panel snapshot. A separate tab opens on user action.
Normal updates are reflected in place.
Goal setup guidance is returned in next_action only when the relevant goal state
changes, not duplicated in content or repeated after every update.

Validation: run `scripts/restart-smoke.mjs` with the configured Node runtime.
It exercises abrupt restart, concurrent processes, linked subplans,
goal identity, cancellation and compact response size through real MCP clients.
Run `scripts/panel-smoke.mjs` for chat identity, cross-chat isolation, linked plans,
external updates, terminal-state retention, and legacy ownership migration.
