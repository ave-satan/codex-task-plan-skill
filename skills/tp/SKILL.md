---
name: tp
description: Show the existing Task Plan card at the end of this chat on explicit request. Does not create a plan or enter planning mode.
---

# Show this chat's plan

Only the main agent may run this command. Call Task Plan's `show_current_task_plan` once with no arguments, even if a panel is already open. The result is the requested inline card. Leave the existing task, goal and panels unchanged. Do not use the automatic opening flow, create a plan, or open a tab.

Keep the reply minimal. If there is no plan or chat identity, report that briefly. If the tool is unavailable, say so. Never infer a plan from conversation history or another chat.
