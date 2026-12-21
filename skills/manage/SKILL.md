---
name: manage
description: Create and maintain a live plan inline in the current chat, with a separate tab on user click and a matching static Codex goal for substantial multi-step work. Do not create plans for short questions or simple one-step edits.
---

# Manage

Only the main agent manages plans and native goals. Delegated agents must skip all Task Plan tools and native goal operations. Report results to the main agent.

Use one root plan per substantial, decomposable task. Continue an existing active plan for the same work. Skip simple questions, single-file inspection and trivial edits. For an explicit request to show this chat's plan again, call `show_current_task_plan` once without arguments, even if a panel is open. Do not start a plan for that request.

## Start

1. Call `create_task_plan` with a short title, 2–12 compact outcome steps and no parent IDs. Separate independent deliverables and respect dependencies. Supply the actual current `thread_id` from host context or `printenv CODEX_THREAD_ID`. If unavailable, omit it and report unavailable goal observation. Never guess an ID. Only open a known plan across chats at the user’s request. Keep the returned `plan_id`.
2. Follow `next_action`. Check the host goal immediately. If no unfinished goal exists and the host supports `create_goal`, create one static goal for this root. The plugin owner authorizes this. Set the goal objective to the plan title exactly. Add no decoration. Set a budget only on explicit request. Keep the objective unchanged even if the plan is renamed. Never replace an unfinished goal or reset its accounting.
3. Call `get_task_plan` to confirm `goal.state` is `linked` before work. Supply the real thread ID here if omitted earlier. If binding fails, report the specific limitation once and use [recovery](references/recovery.md). Continue the same plan.
4. Call `ensure_task_plan_panel`. Only on a fresh `should_open: true`, call `open_task_plan_panel` once with its returned `open_token`. Otherwise keep the current view. Let the user expand the inline card. Never open a tab or companion automatically, request a click, poll the panel or render extra cards for updates.

## Execute

- Before starting, identify ready independent branches. On large tasks delegate them early by default. Keep small edits local unless a role assignment applies. Reassess when dependencies change. State a concrete reason for sequential execution of large work. Before delegation, parallel execution or reassignment, read [assignments and categories](references/delegation.md). Only the main agent accepts results and changes step status.
- Mark each step `in_progress` before work. Keep exactly one ordinary main-agent step active. Extra active steps require assigned `agents`, linked subplans or a concise `parallel_activity` identifying a real background operation. Sequential edits do not qualify as parallel work.
- Use concise titles and notes in the chat's language. Preserve identifiers, respect artifact language rules and keep internal reasoning private. Update `note` at substantive checkpoints with the result, next action or blocker. Include technical details only when needed for a decision or verification. Short steps may finish directly.
- Use `waiting_for_user` only when no useful work can continue without a direct answer or decision. Put the question in the note and resume with `in_progress` after the answer. Use `blocked` with a reason for other obstacles.
- For scope or sequence changes, use `revise_task_plan` on the active plan instead of creating a replacement. Rename plans or retained steps, append pending steps, remove only pending or skipped leaves and supply all retained IDs for reordering. Preserve completed work.
- Maintain existing linked subplans yourself. Their status propagates automatically. Never delegate plan management or create a subplan goal. After cancellation blocks a parent step, resolve remaining work and wait for all children to become terminal before completing or skipping that step.
- Never recreate or update the goal to mirror progress. Never resume a user-paused goal or recreate a cleared one. On pause, resumption, binding problems, cross-chat requests or empty panels, use [recovery](references/recovery.md). Never substitute another chat's plan.

## Finish

Mark finished work promptly. Completing or skipping all steps completes the plan automatically. Completed plans and their subplans are read-only. New work requires a new plan. On abandonment call `cancel_task_plan` without falsely completing the goal.

Only close a native goal created for this root plan. After achieving its outcome and completing the root, immediately recheck `get_goal` and `get_task_plan` before calling `update_goal` with `status: "complete"`. Require the original objective, the same goal ID when exposed, an active host goal, and a fresh root snapshot with `goal.state: linked`, `availability: available` and `status: active`. Skip closure on missing evidence, replacement, pause, or mismatch. Never close a pre-existing unrelated goal.

Publish no automatic completion card. Only on explicit request to save a separate final card, call `publish_completed_task_plan`. See [panel retention](references/recovery.md) for missing snapshots. Never recreate expired plans to restore a view.
