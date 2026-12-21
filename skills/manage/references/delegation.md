# Parallel execution

For large tasks, delegation is the default when independent work is available. Typical triggers are changes across several components, repository-wide reviews, research with separate evidence sources, or several independently verifiable deliverables.

- Identify ready branches during the initial orientation and launch useful subagents before doing the whole investigation or implementation yourself. One independent branch is enough to start. Use the available concurrency slots for separate substantial assignments as they become ready.
- Delegate within the user's authorized scope without asking for an extra confirmation. Each assignment must name its deliverable, necessary context, dependencies, allowed files or read-only scope, and expected checks. Tell subagents to report results to the main agent and avoid Task Plan tools. Give concurrent writers separate file ownership, or separate read-only discovery and review from shared edits.
- Reuse a worker for clarification, correction, or continuation of its original deliverable. Reuse is also allowed for a different assignment when the worker has the same role: state the new assignment and its relevant inputs explicitly, and treat prior task-specific assumptions as unverified. Otherwise start a fresh subagent for semantically different work, supplying only relevant context. An idle worker alone is not a reason to reuse it. Repeating “ignore previous instructions” does not reset an old worker's context.
- Keep useful independent work for the main agent. While workers run, continue that work. Wait when the next required action actually depends on a worker's result. Integrate and verify returned work before dependent steps start.
- Keep small edits local unless applicable role instructions require delegation. For a large task, proceed sequentially only for a concrete reason, such as unfinished prerequisites, an unresolved shared-file conflict, unavailable delegation tools, or an explicit user constraint. State that reason briefly in a progress update and reassess when it changes. A general claim about coordination overhead is insufficient when ready independent branches have been identified.
- Reflect real assignments in the plan immediately. Assigned subagent steps can run alongside the main agent's single foreground step. Reconcile missing hook events manually, retain completed icons, and revise the plan when new branches are discovered. Avoid duplicate assignments and invented workers.

## Assignment tracking

Assign each subagent to one open step. Pass the exact task_name from spawn_agent in agents, for example `{ "name": "backend", "task_name": "/root/api", "category": "implementation", "status": "working" }`. Choose the category by deliverable. Use the same task_name for followup_task on that assignment. Trusted hooks update the icon on launch, follow-up, and stop. A stopped agent still needs acceptance. Only the main agent changes step status. When replacing an agent, send the complete updated list with the new task_name in place of the old one. Close or release the previous assignment before reusing a worker on another step. Assign the new step before sending the follow-up. For older hosts with only a native agent_id, use that field for the initial launch. When events are missing or an agent is interrupted, omit both identifiers and set status manually. Retain completed icons on closed steps. Use parallel_activity for real non-agent concurrency.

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
