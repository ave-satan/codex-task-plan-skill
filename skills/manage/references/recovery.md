# Panel and goal recovery

## Chat identity and retention

Each chat displays its latest root plan. A known plan ID may be opened across chats at the user's request. Never rebind it to another chat. Read the known plan to diagnose an empty view or report missing chat identity. Do not duplicate the plan or change focus or Space behavior.

A mounted card or tab keeps its completed snapshot. The database removes the completed root and its subplans after 30 seconds, regardless of publication or render receipts. A remounted view can therefore be empty. Never recreate the plan or publish a replacement to repair this. Cancelling the displayed plan also closes its separate tab.

## Goal observation details

The local read-only adapter observes the goal database during panel refreshes. It initially binds only to an unfinished goal whose objective exactly matches the original plan title, then remembers that goal's ID. A changed objective on the same goal keeps the binding. A cleared or replaced goal detaches the goal link without changing the plan's chat. Do not automatically recreate a user-cleared goal or resume a user-paused goal. Native goal controls remain under user control.

Pause, blocking, and usage/budget limits are displayed as a separate execution status. Do not reset step statuses, notes, or assignments because of a pause or resume. On continuation, read the existing plan and verify actual work before updating it. Background operations may still finish during a goal pause; record their real result. A completed native goal never automatically completes unfinished plan steps. If the goal is complete but steps remain, reconcile the discrepancy against actual results.

This adapter depends on the local Codex `goals_1.sqlite` format and opens it read-only. The goal reader and lifecycle hook use the first nonempty value of `CODEX_SQLITE_HOME` and `CODEX_HOME`. Without either, they infer the profile from `<profile>/plugins/cache/<marketplace>/task-plan/<version>` or fall back to `~/.codex`. The plan store follows the same rule except that it ignores `CODEX_SQLITE_HOME` and honors `TASK_PLAN_DB` as an explicit database path. If the host uses a custom `sqlite_home` setting, pass that directory as `CODEX_SQLITE_HOME` to the plugin process. Missing or incompatible storage is shown as an unavailable connection, never interpreted as cancellation.
