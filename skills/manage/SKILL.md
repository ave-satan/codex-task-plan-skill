---
name: manage
description: Create and maintain a live plan inline in the current chat, with a separate tab on user click and a matching static Codex goal for substantial multi-step work. Do not create plans for short questions or simple one-step edits.
---

# Manage

Only the main agent uses this plugin. If you are a delegated subagent, do not call any task-plan tools: do not create, read, update, score, show or cancel plans, and do not create a native goal for your assignment. Report progress and results to the main agent instead. The main agent uses one root plan per substantial task only when the work is meaningfully decomposable.

1. Call `create_task_plan` with a short title and 2-12 outcome-oriented steps. Represent actual dependencies and independently deliverable branches. Give ready independent branches their own steps so they can run concurrently with the main agent's foreground work. Keep dependent work in order. For a root plan, omit `parent_plan_id` and `parent_step_id`.
2. Keep the returned `plan_id` with the task context. A known plan ID may be opened from another conversation when the user provides or requests it; never guess an ID.
3. When the `create_goal` host tool is available and there is no unfinished goal, create one static goal immediately after creating the root plan. This behavior is explicitly requested by the plugin owner and does not require another confirmation. Do not create a separate native goal for a subplan. Do not set a token budget unless the user explicitly supplied one.
4. Set the goal objective to the plan title exactly, with no icon, step count, checklist, completion clause, or progress text. The chat panel already carries those details. Never change the goal objective later.

   ```text
   <plan title>
   ```

5. If an unfinished goal already exists, do not replace it or reset its accounting. Keep that goal and create only the task plan.
6. Call `ensure_task_plan_panel` after establishing the goal binding. This check never renders UI. If it returns `should_open: false`, keep the existing active/opening view and do not call a renderer. Only when it returns `should_open: true`, call `open_task_plan_panel` once with its returned `open_token` to show the live plan inline in the conversation. A separate tab opens only when the user clicks the card's expansion control or chooses **План этого чата** from the chat's panel menu. Never open a tab automatically or ask the user to open one just to show a new plan. Never call the rendering tool without fresh permission from the check. Do not repeatedly render the plan on updates.

   Before executing the plan, apply **Parallel execution** below. Revisit the split as discovery reveals new independent work or a dependency becomes ready.

7. Before starting a step, mark it `in_progress`. Keep exactly one ordinary main-agent step active. Additional steps may be `in_progress` only when each extra branch has assigned `agents`, linked subplans, or a concise `parallel_activity` naming an actual concurrent background operation. Related edits performed sequentially by the same agent do not qualify as parallel work: keep one step active, then advance or revise the plan. Supply an honest numeric `progress` only when measurable.
8. The main agent records actual assignments in `agents`, for example `{ "name": "reviewer", "category": "review", "status": "working" }`. Choose the category from the delegated task using the table below. When `spawn_agent` supplies the exact native `agent_id` for a fresh subagent, include it and keep it on updates to that assignment. Trusted Codex hooks can stop the icon animation when the subagent stops. Keep manual status updates for unknown IDs, interrupted or reused workers, and when hooks are unavailable. A name or role cannot identify an agent for the hooks. The main agent still owns the assignment and all step transitions. When a subagent finishes, promptly reconcile its assignment as `completed`, retaining the icon as history. Replace the complete list when assignments change. Before resuming a worker, explicitly set `working` and omit its old `agent_id` from the resumed assignment. A different assignment may reuse a subagent with the same role; otherwise start a fresh subagent. Omitted status means working for legacy entries. If no worker remains, complete the finished step or reflect an actual blocker before starting another ordinary foreground step. For genuine non-agent concurrency, pass `parallel_activity` describing the real background operation.
9. In delegation prompts, tell subagents not to use this plugin and to return their progress/results to the main agent. Do not ask them to create subplans. Existing linked subplans remain supported for compatibility and are maintained only by the main agent; their progress still propagates to the parent automatically. If cancellation leaves a linked step blocked, resolve its outstanding work first. Once all children are terminal, explicitly mark that step completed or skipped as appropriate.
10. When scope or sequencing changes while the plan is active, call `revise_task_plan` on that plan instead of creating a replacement. It may rename the plan or retained steps, append pending steps, remove only pending or skipped leaf steps, and reorder retained steps by supplying all their IDs. Preserve completed work as history; never remove a completed or active step. Never reuse, reopen, rename, append work to, or change steps of a completed plan, including its linked subplans. Completed plans are historical records and may only be viewed; new work requires a new plan with a new ID, even in the same conversation or on the same topic. Revising an active subplan automatically changes its parent-step progress. Keep the native goal objective unchanged even if the active plan title changes.
11. Update ordinary steps as observable work changes. Use `waiting_for_user` only when further progress genuinely requires a direct answer or decision from the user; put the concise question in the step note, then return the step to `in_progress` when the answer arrives. Do not use it while safe useful work can continue. Use `blocked` for a non-user obstacle or failure and include a concise note. Never recreate or update the goal merely to mirror step progress.
12. The open panel reads live state itself. Update the plan through the normal tools; do not poll it from the agent, reopen it, or create extra cards after each response.
13. Each chat shows only its latest root plan. Subplans remain attached to root steps. Do not use another chat's plan as a fallback, bind a known plan to another chat, or create a duplicate merely because a panel is empty. Read the known plan to diagnose binding or report that the current chat identity was not provided.
14. Mark completed work promptly. Completing or skipping every step completes the plan automatically. Do not publish another card automatically at completion. Call `publish_completed_task_plan` only when the user explicitly asks to save a final card in the conversation history independently of live storage. Already mounted inline cards and tabs keep the completed snapshot and remain open. The plugin removes the completed root and its subplans from the database after 30 seconds, regardless of final-card publication or render receipts. A remounted view may be empty after cleanup; do not recreate the plan or publish a replacement card to repair this. Cancelling the displayed plan also closes its separate tab. Do not open a separate tab for completion.
15. Only close a native goal created for this root plan. After achieving its outcome and completing the root, immediately recheck `get_goal` and `get_task_plan` before calling `update_goal` with `status: "complete"`. Require the original objective, the same goal ID when exposed, an active host goal, and a fresh root snapshot with `goal.state: linked`, `availability: available` and `status: active`. Skip closure on missing evidence, replacement, pause, or mismatch. Never close a pre-existing unrelated goal.
16. If work on any plan is abandoned, call `cancel_task_plan`. Do not falsely complete the goal.

Do not create a plan merely to answer a question, inspect one file, or perform a trivial edit. Keep step titles compact and do not expose internal reasoning.

## Chat language

Plan titles, step titles, and step notes may follow the active conversation style. Keep actions, outcomes, and blockers clear. Preserve technical identifiers verbatim. Follow the applicable language rules for public artifacts, code, commits, and PRs.

## Parallel execution

For large tasks, delegation is the default when independent work is available. Typical triggers are changes across several components, repository-wide reviews, research with separate evidence sources, or several independently verifiable deliverables.

- Identify ready branches during the initial orientation and launch useful subagents before doing the whole investigation or implementation yourself. One independent branch is enough to start. Use the available concurrency slots for separate substantial assignments as they become ready.
- Delegate within the user's authorized scope without asking for an extra confirmation. Each assignment must name its deliverable, necessary context, dependencies, allowed files or read-only scope, and expected checks. Tell subagents to report results to the main agent and avoid Task Plan tools. Give concurrent writers separate file ownership, or separate read-only discovery and review from shared edits.
- Reuse a worker for clarification, correction, or continuation of its original deliverable. Reuse is also allowed for a different assignment when the worker has the same role: state the new assignment and its relevant inputs explicitly, and treat prior task-specific assumptions as unverified. Otherwise start a fresh subagent for semantically different work, supplying only relevant context. An idle worker alone is not a reason to reuse it. Repeating “ignore previous instructions” does not reset an old worker's context.
- Keep useful independent work for the main agent. While workers run, continue that work. Wait when the next required action actually depends on a worker's result. Integrate and verify returned work before dependent steps start.
- Keep small edits local. For a large task, proceed sequentially only for a concrete reason, such as unfinished prerequisites, an unresolved shared-file conflict, unavailable delegation tools, or an explicit user constraint. State that reason briefly in a progress update and reassess when it changes. A general claim about coordination overhead is insufficient when ready independent branches have been identified.
- Reflect real assignments in the plan immediately. Assigned subagent steps can run alongside the main agent's single foreground step. Mark finished workers `completed` promptly, retain their icons, and revise the plan when new branches are discovered. Avoid duplicate assignments and invented workers.

## Panel preference

The installed plugin shows the live plan inline in the conversation by default. The same view can expand to a native tab only on user click. Do not launch the separate companion window, automatically expand the view, or change focus/Space behavior to show the plan. The view determines its chat from Codex metadata. When that metadata is unavailable it stays empty, rather than showing a plan from another chat.

## Agent work categories

Use one category for the current assignment, not for the agent's name or permanent persona. Choose its primary deliverable; reclassify only when its actual assignment changes, not on every progress update. Multiple agents on a step may have different categories. Never add fictional agents to display icons. For legacy assignments whose task is unknown, omit `category` and keep the neutral icon.

| Category | Primary work |
| --- | --- |
| `research` | Gather facts and sources, investigate options |
| `architecture` | Design architecture, contracts and component boundaries |
| `design` | Visual design, layout, typography and UX |
| `implementation` | Implement or change application behavior |
| `diagnostics` | Reproduce a failure and identify its cause |
| `testing` | Write/run tests or verify acceptance requirements |
| `review` | Independently critique existing code or decisions |
| `data` | Transform, analyze, import or reconcile datasets |
| `documentation` | Write documentation, guides or explanatory text |
| `operations` | Configure, deploy and maintain services/infrastructure |

Prefer `diagnostics` for finding why something fails, `testing` for checking whether it meets requirements, and `review` for independent critique. Running tests as one part of an implementation does not change `implementation` into `testing`; likewise, a design document can remain `architecture` when its output is architectural decisions.

Do not classify every Council specialist as `review` merely because the workflow calls its outputs reviews or the agent name contains `_review`. Classify the current deliverable: gathering documented facts is `research`; designing alternatives, contracts, or making an architectural arbitration decision is `architecture`; independently critiquing an existing proposal is `review`. A security or data specialist can legitimately be `review` when reviewing a proposal; domain expertise alone does not determine the icon. When an agent moves from critique to creating a design, update its category for that assignment. Do not force category diversity when the assignments genuinely are all reviews.

## Native goal integration

After creating a root plan, follow its `next_action`: check the host goal, create the matching goal when authorized and no unfinished goal exists, then call `get_task_plan` to confirm `goal.state` is `linked` before starting work. If you omitted the thread ID at creation, supply the actual current `thread_id` to `get_task_plan`; do not recreate the plan. If a conflicting goal, missing authorization, unavailable host tool, or storage problem prevents this, report the specific limitation once rather than silently skipping goal setup. Never replace an unfinished goal to satisfy this check. Then open the panel as described above.

## Honest step progress

For a newly started step, omit `progress` when no defensible percentage exists. Unknown progress is `null` and displays an indeterminate activity bar, not zero percent. Use numeric percentages only for measured completion; use `progress: null` to explicitly clear a percentage that is no longer meaningful. During the same step, omitting the field preserves its value. Update the step's concise `note` at substantive checkpoints (a result produced, verification started, or a concrete blocker found), even if the percentage is unknown. Write the note as a short, plain-language hint about the result or next action; omit implementation details such as API names, file paths, hashes, and diagnostic measurements unless the user needs them to decide or verify something. Short steps may move straight to completion. Do not invent intermediate percentages or generate updates merely to animate the UI.

## Goal observation details

For a root plan, supply the actual current `thread_id` to `create_task_plan`. In a local task, obtain it from the host context or `printenv CODEX_THREAD_ID`; never guess it or take the ID of a neighboring task. If the ID is unavailable, omit it and use the plan without native goal observation. Subplans inherit their root plan's binding.

The local read-only adapter observes the goal database during panel refreshes. It initially binds only to an unfinished goal whose objective exactly matches the original plan title, then remembers that goal's ID. A changed objective on the same goal keeps the binding. A cleared or replaced goal detaches the goal link without changing the plan's chat. Do not automatically recreate a user-cleared goal or resume a user-paused goal. Native goal controls remain under user control.

Pause, blocking, and usage/budget limits are displayed as a separate execution status. Do not reset step statuses, percentages, notes, or assignments because of a pause or resume. On continuation, read the existing plan and verify actual work before updating it. Background operations may still finish during a goal pause; record their real result. A completed native goal never automatically completes unfinished plan steps. If the goal is complete but steps remain, reconcile the discrepancy against actual results.

This adapter depends on the local Codex `goals_1.sqlite` format and opens it read-only. It uses `CODEX_SQLITE_HOME` when provided, otherwise `CODEX_HOME` (default `~/.codex`). If the host uses a custom `sqlite_home` setting, pass that directory as `CODEX_SQLITE_HOME` to the plugin process. Missing or incompatible storage is shown as an unavailable connection, never interpreted as cancellation.
