import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool as registerTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { readGoal, syncGoalLink } from "./goal-reader.mjs";
import { workCategories, workCategoryIds } from "./work-categories.mjs";
import { openPlanStore } from "./plan-store.mjs";
import { hostThreadId, planThreadId, latestChatPlan, planEmoji } from "./chat-panel.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const categoryIcons = Object.fromEntries(await Promise.all(workCategories.map(async ({ id, label }) => [
  id, { label, src: `data:image/png;base64,${(await readFile(join(root, "assets", "agent-icons", `${id}.png`))).toString("base64")}` },
])));
const panelUri = "ui://codex-task-plan/chat-panel-v20.html";
const archiveUri = "ui://codex-task-plan/completed.html";
const plans = new Map();
const store = openPlanStore();
function registerAppTool(server, name, config, handler) {
  return registerTool(server, name, config, (...args) => store.run(plans, () => {
    if (["update_task_plan_step", "revise_task_plan", "cancel_task_plan"].includes(name)) {
      let plan = requirePlan(args[0].plan_id);
      const extra = args[1];
      const thread = hostThreadId(extra);
      const owner = planThreadId(plan, plans);
      if ((!thread && (extra?._meta?.thread_id !== undefined || extra?._meta?.threadId !== undefined))
          || (owner && thread !== owner)) {
        throw new Error('Cannot change a plan belonging to another chat.');
      }
      while (plan) {
        if (plan.status === "completed") {
          throw new Error("Completed task plans are read-only. Create a new plan for new work; do not reuse or reopen a completed plan.");
        }
        if (plan.status === "cancelled" && !(name === "cancel_task_plan" && plan.id === args[0].plan_id)) {
          throw new Error("Cancelled task plans are read-only. Create a new plan for new work.");
        }
        plan = plan.parentPlanId ? requirePlan(plan.parentPlanId) : null;
      }
    }
    return handler(...args);
  }, {
    // A mounted view can collect its own final snapshot during retention.
    finalPlanId: ['get_chat_task_plan', 'ack_task_plan_panel'].includes(name) ? args[0].plan_id : null,
    stampSnapshot: ['open_task_plan_panel', 'show_current_task_plan', 'render_task_plan_panel', 'get_chat_task_plan'].includes(name),
    ...(['ensure_task_plan_panel', 'open_task_plan_panel', 'show_current_task_plan', 'render_task_plan_panel', 'get_chat_task_plan', 'release_task_plan_panel', 'ack_task_plan_panel', 'get_task_plan_panel_status'].includes(name)
      ? { scopeThreadId: hostThreadId(args[1]) } : {}),
  }));
}

const statuses = ["pending", "in_progress", "waiting_for_user", "completed", "blocked", "skipped"];
const agentSchema = z.object({
  name: z.string().min(1).max(80),
  status: z.enum(["working", "completed"]).optional().describe("Initial or manual status. Hook events can update the icon without closing a step."),
  task_name: z.string().regex(/^\/root\/[a-z0-9_]+$/).max(128).optional().describe("Exact canonical task_name returned by spawn_agent, e.g. /root/probe. Keep it when reusing the agent. Omit for manual tracking."),
  agent_id: z.string().min(1).max(128).optional().describe("Legacy native agent ID for a fresh agent when no task_name is available."),
  category: z.enum(workCategoryIds).optional().describe(
    "Choose by the current assignment's primary deliverable, not the agent name or a workflow calling all outputs reviews, without an extra model call. Creating alternatives or arbitrating architecture is architecture; gathering evidence is research; critiquing an existing proposal is review. "
    + workCategories.map(({ id, task }) => `${id}: ${task}`).join("; ")
    + ". Omit only for an old assignment whose task is unknown."
  ),
});
const renamedStepSchema = z.object({
  step_id: z.string().min(1),
  title: z.string().min(1).max(180),
});

function stepProgress(step) {
  if (step.status === "completed" || step.status === "skipped") return 100;
  if (step.status === "in_progress") return step.progress;
  return 0;
}

function planProgress(plan) {
  if (!plan.steps.length) return 0;
  if (plan.steps.some((step) => stepProgress(step) === null)) return null;
  return Math.round(
    plan.steps.reduce((total, step) => total + stepProgress(step), 0) / plan.steps.length,
  );
}

function effectiveAgents(step, runs) {
  if (step.status !== "in_progress" || !runs.length) return step.agents;
  return step.agents.map(agent => {
    const run = runs.find(row => row.step_id === step.id && (agent.task_name
      ? row.task_name === agent.task_name
      : agent.agent_id && !row.task_name && row.agent_id === agent.agent_id));
    return run ? { ...agent, status: run.status ?? "completed" } : agent;
  });
}

function isMainAgentForegroundStep(step, stopped) {
  return step.status === "in_progress"
    && !effectiveAgents(step, stopped).some(agent => agent.status !== "completed")
    && !step.parallelActivity
    && step.childPlanIds.length === 0;
}

function assertValidParallelWork(plan, proposedStep) {
  // Several workers may stop together. Always allow reconciliation.
  if (proposedStep.status !== "in_progress") return;
  const stopped = store.agentStatuses(plan.id);
  if (isMainAgentForegroundStep(proposedStep, stopped) && plan.steps.some(step =>
    step.id !== proposedStep.id && isMainAgentForegroundStep(step, stopped))) {
    throw new Error(
      "Only one main-agent step may be in progress. Use agents, linked subplans, or parallel_activity for genuine concurrent work.",
    );
  }
}

function snapshot(plan) {
  let rootPlan = plan;
  while (rootPlan.parentPlanId) rootPlan = requirePlan(rootPlan.parentPlanId);
  if (rootPlan.goalLink) {
    rootPlan.goalLink = syncGoalLink(rootPlan.goalLink, readGoal(rootPlan.goalLink.threadId));
  }
  const finished = plan.steps.filter((step) =>
    step.status === "completed" || step.status === "skipped"
  ).length;
  const agentStatuses = plan.status === "active" ? store.agentStatuses(plan.id) : [];
  return {
    id: plan.id,
    goal: rootPlan.goalLink ? {
      state: rootPlan.goalLink.state,
      availability: rootPlan.goalLink.availability,
      status: rootPlan.goalLink.status,
    } : null,
    title: plan.title,
    status: plan.status,
    revision: plan.revision,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    completedAt: plan.completedAt,
    progress: planProgress(plan),
    parent: plan.parentPlanId
      ? { plan_id: plan.parentPlanId, step_id: plan.parentStepId }
      : null,
    finished,
    total: plan.steps.length,
    steps: plan.steps.map((step) => {
      const { childPlanIds, ...publicStep } = step;
      return {
        ...publicStep,
        agents: effectiveAgents(step, agentStatuses),
        childPlans: childPlanIds
          .map((planId) => plans.get(planId))
          .filter(Boolean)
          .map((child) => ({
            id: child.id,
            title: child.title,
            status: child.status,
            progress: planProgress(child),
          })),
      };
    }),
  };
}

function resultFor(plan, text, extra = {}, stepId = null, compact = false) {
  if (stepId || plan.status === "cancelled") store.syncAssignments(plans);
  const publicPlan = snapshot(plan);
  const needsGoal = !plan.parentPlanId && plan.status === "active"
    && (!publicPlan.goal || publicPlan.goal.state === "waiting");
  const goalNotice = JSON.stringify(publicPlan.goal ?? { state: "unbound" });
  const nextAction = needsGoal && plan.lastGoalNotice !== goalNotice
    ? `Check get_goal; create a matching goal only when authorized and no unfinished goal exists. Objective: ${JSON.stringify(plan.originalTitle ?? plan.title)}. Otherwise report the limitation once. Never replace or recreate a user-cleared goal.`
    : null;
  plan.lastGoalNotice = goalNotice;
  const payload = compact ? {
    plan_id: plan.id, revision: plan.revision, status: plan.status,
    finished: publicPlan.finished, total: publicPlan.total, progress: publicPlan.progress,
    ...(stepId ? { step: publicPlan.steps.find(step => step.id === stepId) } : {}),
  } : { plan: publicPlan };
  return {
    structuredContent: { ...payload, next_action: nextAction, ...extra },
    content: [{ type: "text", text }],
  };
}

function requirePlan(planId) {
  const plan = plans.get(planId);
  if (!plan) throw new Error(`Task plan not found: ${planId}`);
  return plan;
}

function touch(plan) {
  plan.revision += 1;
  plan.updatedAt = new Date().toISOString();
  const allFinished = plan.steps.every((step) =>
    step.status === "completed" || step.status === "skipped"
  );
  if (allFinished && plan.status === "active") {
    plan.status = "completed";
    plan.completedAt = plan.updatedAt;
  }
}

function syncLinkedStep(parent, step, visited = new Set()) {
  if (visited.has(parent.id)) throw new Error("Task plan hierarchy contains a cycle");
  visited.add(parent.id);
  const children = step.childPlanIds.map((planId) => requirePlan(planId));
  if (!children.length) return;

  step.progress = children.some((child) => planProgress(child) === null) ? null : Math.round(
    children.reduce((total, child) => total + planProgress(child), 0) / children.length,
  );
  const allCompleted = children.every((child) => child.status === "completed");
  const allTerminal = children.every((child) =>
    child.status === "completed" || child.status === "cancelled"
  );
  if (allCompleted) {
    step.status = "completed";
    step.progress = 100;
    step.agents = step.agents.map(agent => ({ ...agent, status: "completed" }));
  } else if (allTerminal) {
    step.status = "blocked";
    step.agents = [];
  } else {
    step.status = "in_progress";
  }
  touch(parent);

  if (parent.parentPlanId) {
    const grandparent = requirePlan(parent.parentPlanId);
    const parentStep = grandparent.steps.find((item) => item.id === parent.parentStepId);
    if (!parentStep) throw new Error(`Parent task plan step not found: ${parent.parentStepId}`);
    syncLinkedStep(grandparent, parentStep, visited);
  }
}

function propagatePlanProgress(plan) {
  if (!plan.parentPlanId) return;
  const parent = requirePlan(plan.parentPlanId);
  const step = parent.steps.find((item) => item.id === plan.parentStepId);
  if (!step) throw new Error(`Parent task plan step not found: ${plan.parentStepId}`);
  syncLinkedStep(parent, step);
}

const settingsCapability = { readTool: 'read_task_plan_settings', updateTool: 'update_task_plan_settings' };
const panelSettingsValues = z.strictObject({ showAgentIcons: z.boolean() });
const server = new McpServer(
  { name: "codex-task-plan", version: "0.4.1", title: "Task Plan" },
  {
    capabilities: { experimental: { 'openai/settings': settingsCapability } },
    instructions: "Only the main agent manages this plugin. Delegated subagents must not call any task-plan tools; they report results to the main agent. Reuse a worker to clarify, correct, or continue its original deliverable, or for a different assignment with the same role. For a new assignment, state its scope and inputs explicitly and treat prior task-specific assumptions as unverified. Otherwise start a fresh subagent for semantically different work, with only relevant context. Keep completed agent icons with status=completed; only working agents count as parallel work. " +
      "Create one plan only for substantial decomposed work. Represent actual dependencies and independently deliverable branches. For large tasks, delegate ready independent branches early by default when tools and the user's scope allow it, and continue useful main-agent work while they run. Sequential execution of a large task needs a concrete dependency, write-conflict, tool, or user constraint; reassess as work becomes ready. Keep its returned plan_id with the task context and accept a known plan_id from another conversation when explicitly requested. Revise the existing plan when scope changes instead of replacing it. Only one ordinary main-agent step may be in progress; assigned subagent steps may run alongside it. Additional concurrent steps require assigned agents, linked subplans, or a concise parallel_activity describing real background work. Attach the names of currently working subagents to their steps. " +
      "Call ensure_task_plan_panel after goal binding. If it returns should_open=true, use its token to show the plan inline. Tabs open only on user action. When pohuy is active in this chat, plan titles, step titles, and notes may use its selected level as private conversation text. Keep them clear, preserve technical identifiers and the skill's safety boundaries, and do not activate pohuy automatically or extend this exception to public artifacts, code, commits, or PRs. Do not publish another card automatically at completion. Use publish_completed_task_plan only when the user explicitly asks to save a final card. Never show another chat's plan as a fallback.",
  },
);

registerAppTool(
  server,
  "create_task_plan",
  {
    title: "Create task plan",
    description:
      "Create a titled plan for substantial work with multiple meaningful steps. To make it a subplan, provide both parent_plan_id and parent_step_id; its aggregate progress then drives that parent step automatically. Returns a unique plan_id for later updates and rendering.",
    inputSchema: {
      title: z.string().min(1).max(120),
      steps: z.array(z.string().min(1).max(180)).min(2).max(12),
      parent_plan_id: z.string().uuid().optional(),
      parent_step_id: z.string().min(1).optional(),
      thread_id: z.string().uuid().optional().describe("For a root plan, pass the actual current Codex thread ID to observe its matching native goal. Never guess an ID. Subplans inherit the root binding."),
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    _meta: {
      "openai/toolInvocation/invoking": "Creating task plan…",
      "openai/toolInvocation/invoked": "Task plan created",
    },
  },
  async ({ title, steps, parent_plan_id: parentPlanId, parent_step_id: parentStepId, thread_id: threadId }, extra) => {
    const hostThread = hostThreadId(extra);
    if ((extra?._meta?.thread_id !== undefined || extra?._meta?.threadId !== undefined) && !hostThread) throw new Error('Invalid chat identity metadata.');
    if (hostThread && threadId && hostThread !== threadId.toLowerCase()) throw new Error('thread_id does not match the current chat.');
    threadId = hostThread ?? threadId?.toLowerCase();
    if ((parentPlanId && !parentStepId) || (!parentPlanId && parentStepId)) {
      throw new Error("parent_plan_id and parent_step_id must be provided together");
    }
    let parent = null;
    let parentStep = null;
    if (parentPlanId) {
      parent = requirePlan(parentPlanId);
      const owner = planThreadId(parent, plans);
      if (owner && hostThread !== owner) throw new Error('Cannot attach a subplan to another chat.');
      threadId = owner ?? threadId;
      for (let ancestor = parent; ancestor; ancestor = ancestor.parentPlanId ? requirePlan(ancestor.parentPlanId) : null) {
        if (ancestor.status !== "active") throw new Error("Cannot attach a subplan to an inactive plan hierarchy");
      }
      parentStep = parent.steps.find((item) => item.id === parentStepId);
      if (!parentStep) throw new Error(`Parent task plan step not found: ${parentStepId}`);
      if (parentStep.status === "completed" || parentStep.status === "skipped") {
        throw new Error("Cannot attach a subplan to a finished step");
      }
    }
    const now = new Date().toISOString();
    const plan = {
      id: randomUUID(),
      title,
      originalTitle: title,
      status: "active",
      revision: 1,
      createdAt: now,
      createdSequence: store.nextPlanSequence(),
      updatedAt: now,
      completedAt: null,
      parentPlanId: parentPlanId ?? null,
      parentStepId: parentStepId ?? null,
      threadId: threadId ?? null,
      goalLink: !parentPlanId && threadId ? {
        threadId, expectedObjective: title, goalId: null,
        state: "waiting", status: null, availability: "available",
      } : null,
      nextStepNumber: steps.length + 1,
      steps: steps.map((stepTitle, index) => ({
        id: `step-${index + 1}`,
        title: stepTitle,
        status: "pending",
        progress: null,
        note: "",
        agents: [],
        parallelActivity: "",
        childPlanIds: [],
      })),
    };
    plans.set(plan.id, plan);
    if (parent && parentStep) {
      parentStep.childPlanIds.push(plan.id);
      syncLinkedStep(parent, parentStep);
    }
    return resultFor(plan, `Created task plan ${plan.id}.`, { plan_id: plan.id });
  },
);

registerAppTool(
  server,
  "revise_task_plan",
  {
    title: "Revise task plan",
    description:
      "Revise an active plan when scope changes without losing state on retained steps. Optionally rename the plan or steps, append new pending steps, remove only pending or skipped leaf steps, and provide the complete remaining step order. Completed plans are read-only: create a new plan for new work. Linked parent progress is recalculated automatically.",
    inputSchema: {
      plan_id: z.string().uuid(),
      title: z.string().min(1).max(120).optional(),
      rename_steps: z.array(renamedStepSchema).max(12).optional(),
      add_steps: z.array(z.string().min(1).max(180)).max(10).optional(),
      remove_step_ids: z.array(z.string().min(1)).max(10).optional(),
      order: z.array(z.string().min(1)).min(2).max(12).optional(),
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    _meta: {
      "openai/toolInvocation/invoking": "Revising task plan…",
      "openai/toolInvocation/invoked": "Task plan revised",
    },
  },
  async ({
    plan_id: planId,
    title,
    rename_steps: renameSteps = [],
    add_steps: addSteps = [],
    remove_step_ids: removeStepIds = [],
    order,
  }) => {
    const plan = requirePlan(planId);
    if (plan.status === "cancelled") throw new Error("Cannot revise a cancelled task plan");
    if (title === undefined && !renameSteps.length && !addSteps.length && !removeStepIds.length && !order) {
      throw new Error("No task plan changes were provided");
    }

    const stepById = new Map(plan.steps.map((step) => [step.id, step]));
    const renamedIds = new Set();
    for (const item of renameSteps) {
      if (!stepById.has(item.step_id)) throw new Error(`Task plan step not found: ${item.step_id}`);
      if (renamedIds.has(item.step_id)) throw new Error(`Duplicate renamed step: ${item.step_id}`);
      renamedIds.add(item.step_id);
    }

    const removedIds = new Set(removeStepIds);
    if (removedIds.size !== removeStepIds.length) throw new Error("Duplicate removed step ID");
    for (const stepId of removedIds) {
      const step = stepById.get(stepId);
      if (!step) throw new Error(`Task plan step not found: ${stepId}`);
      if (step.status !== "pending" && step.status !== "skipped") {
        throw new Error(`Only pending or skipped steps may be removed: ${stepId}`);
      }
      if (step.childPlanIds.length) throw new Error(`Cannot remove a step with linked subplans: ${stepId}`);
    }

    const retainedSteps = plan.steps.filter((step) => !removedIds.has(step.id));
    const finalCount = retainedSteps.length + addSteps.length;
    if (finalCount < 2 || finalCount > 12) {
      throw new Error("A revised task plan must contain 2-12 steps");
    }

    if (order) {
      const expectedIds = new Set(retainedSteps.map((step) => step.id));
      const orderedIds = new Set(order);
      if (orderedIds.size !== order.length || order.length !== expectedIds.size) {
        throw new Error("Order must contain every retained step ID exactly once");
      }
      for (const stepId of order) {
        if (!expectedIds.has(stepId)) throw new Error(`Order contains an unknown or removed step: ${stepId}`);
      }
    }

    if (title !== undefined) plan.title = title;
    for (const item of renameSteps) stepById.get(item.step_id).title = item.title;
    plan.steps = order ? order.map((stepId) => stepById.get(stepId)) : retainedSteps;
    const addedSteps = addSteps.map((stepTitle) => {
      const step = {
        id: `step-${plan.nextStepNumber++}`,
        title: stepTitle,
        status: "pending",
        progress: null,
        note: "",
        agents: [],
        parallelActivity: "",
        childPlanIds: [],
      };
      plan.steps.push(step);
      return { id: step.id, title: step.title };
    });
    touch(plan);
    propagatePlanProgress(plan);
    return resultFor(plan, `Revised task plan ${plan.id}.`, { added_steps: addedSteps }, null, true);
  },
);

registerAppTool(
  server,
  "update_task_plan_step",
  {
    title: "Update task plan step",
    description:
      "Update one step in the current conversation's plan. Use waiting_for_user only when progress requires a direct user answer, and put the concise question in note. Only one ordinary main-agent step may be in progress. Additional concurrent steps require assigned agents, linked subplans, or parallel_activity describing a real background operation. Use progress only for in-progress work and agents for subagents currently working on this step. A step with linked subplans derives status and progress from them; after all children stop, explicitly complete or skip a blocked step once cancelled work is resolved. Otherwise only notes and agents are editable. Completing the final unfinished step completes the plan automatically.",
    inputSchema: {
      plan_id: z.string().uuid(),
      step_id: z.string().min(1),
      status: z.enum(statuses),
      progress: z.number().int().min(0).max(100).nullable().optional().describe("Measured percentage only. null means unknown and shows an indeterminate activity bar. Omit to preserve it during the same step; update note at meaningful checkpoints, never invent percentages."),
      note: z.string().max(240).optional(),
      agents: z.array(agentSchema).max(8).optional(),
      parallel_activity: z.string().max(160).optional().describe("Describe real background work, or pass an empty string to clear it."),
    },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    _meta: {
      "openai/toolInvocation/invoking": "Updating task plan…",
      "openai/toolInvocation/invoked": "Task plan updated",
    },
  },
  async ({
    plan_id: planId,
    step_id: stepId,
    status,
    progress,
    note,
    agents,
    parallel_activity: parallelActivity,
  }) => {
    const plan = requirePlan(planId);
    const step = plan.steps.find((item) => item.id === stepId);
    if (!step) throw new Error(`Task plan step not found: ${stepId}`);
    if (step.childPlanIds.length) {
      if (parallelActivity !== undefined) {
        throw new Error("parallel_activity is unnecessary for a step driven by linked subplans");
      }
      if (note !== undefined) step.note = note;
      if (agents !== undefined) step.agents = agents;
      // Keep cancelled children as history. Only an explicit resolution may
      // override a block, and never while a child is still running.
      if (step.status === "blocked" && ["completed", "skipped"].includes(status)
          && step.childPlanIds.every(id => ["completed", "cancelled"].includes(requirePlan(id).status))) {
        step.status = status;
        step.progress = 100;
        step.agents = step.agents.map(agent => ({ ...agent, status: "completed" }));
        touch(plan);
        propagatePlanProgress(plan);
      } else if (!["completed", "skipped"].includes(step.status)) {
        syncLinkedStep(plan, step);
      } else {
        touch(plan);
      }
      return resultFor(plan, `Recalculated ${stepId} from linked subplans.`, {}, stepId, true);
    }
    if (parallelActivity !== undefined && status !== "in_progress") {
      throw new Error("parallel_activity may be used only while a step is in progress");
    }

    const proposedStep = {
      ...step,
      status,
      agents: status === "in_progress" ? (agents ?? step.agents)
        : ["completed", "skipped"].includes(status)
          ? (agents ?? step.agents).map(agent => ({ ...agent, status: "completed" })) : [],
      parallelActivity: status === "in_progress"
        ? (parallelActivity ?? step.parallelActivity)
        : "",
    };
    assertValidParallelWork(plan, proposedStep);

    const previousStatus = step.status;
    step.status = proposedStep.status;
    step.agents = proposedStep.agents;
    step.parallelActivity = proposedStep.parallelActivity;
    if (status === "completed") step.progress = 100;
    else if (status === "pending") step.progress = null;
    else if (progress !== undefined) step.progress = progress;
    else if (status === "in_progress" && ["pending", "completed", "skipped"].includes(previousStatus)) step.progress = null;
    if (note !== undefined) step.note = note;
    else if (parallelActivity) step.note = parallelActivity;
    touch(plan);
    propagatePlanProgress(plan);
    return resultFor(plan, `Updated ${stepId} to ${status}.`, {}, stepId, true);
  },
);

registerAppTool(
  server,
  "get_task_plan",
  {
    title: "Read task plan",
    description: "Read the latest state of a task plan by its known plan_id.",
    inputSchema: {
      plan_id: z.string().uuid(),
      thread_id: z.string().uuid().optional().describe("Actual current thread ID, only to establish a missing root goal binding. Never guess or change an existing binding."),
    },
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    _meta: {
      ui: { visibility: ["model", "app"] },
      "openai/widgetAccessible": true,
      "openai/toolInvocation/invoking": "Reading task plan…",
      "openai/toolInvocation/invoked": "Task plan read",
    },
  },
  async ({ plan_id: planId, thread_id: threadId }, extra) => {
    const plan = requirePlan(planId);
    if (threadId) {
      threadId = threadId.toLowerCase();
      const hostThread = hostThreadId(extra);
      if ((extra?._meta?.thread_id !== undefined || extra?._meta?.threadId !== undefined) && !hostThread) throw new Error('Invalid chat identity metadata.');
      if (hostThread && hostThread !== threadId) throw new Error('thread_id does not match the current chat.');
    }
    const owner = planThreadId(plan, plans);
    if (threadId && owner && owner !== threadId.toLowerCase()) throw new Error('The plan is already bound to another chat.');
    if (threadId && !plan.parentPlanId && !plan.threadId) plan.threadId = threadId.toLowerCase();
    if (threadId && !plan.parentPlanId && !plan.goalLink) {
      plan.goalLink = { threadId, expectedObjective: plan.originalTitle ?? plan.title, goalId: null,
        state: "waiting", status: null, availability: "available" };
    }
    return resultFor(plan, `Task plan ${plan.id} is ${plan.status}.`);
  },
);

function panelScope(threadId, plan = latestChatPlan(plans, threadId)) {
  return plan ? threadId + ':' + plan.id : threadId;
}

function chatPanelResult(extra, plan = latestChatPlan(plans, hostThreadId(extra))) {
  const threadId = hostThreadId(extra);
  return {
    structuredContent: { panel: true, thread_id: threadId, settings: store.getPanelSettings(),
      plan: plan ? { ...snapshot(plan), emoji: planEmoji(plan.id) } : null,
      ...(!threadId ? { message: 'Codex не передал ID этого чата. Открой Task Plan через меню панелей чата.' } : {}),
    },
    content: [{ type: 'text', text: plan ? 'План этого чата обновлён.' : 'В этом чате пока нет плана.' }],
  };
}
const panelReadAnnotations = { readOnlyHint: true, openWorldHint: false, destructiveHint: false, idempotentHint: true };
server.registerTool(settingsCapability.readTool, {
  title: 'Настройки Task Plan',
  inputSchema: z.strictObject({}),
  outputSchema: z.object({
    schema: z.object({ type: z.literal('object'), properties: z.object({
      showAgentIcons: z.object({ type: z.literal('boolean'), title: z.string() }),
    }) }),
    values: panelSettingsValues,
  }),
  annotations: panelReadAnnotations,
  _meta: { ui: { visibility: ['app'] } },
}, () => ({
  content: [],
  structuredContent: {
    schema: { type: 'object', properties: {
      showAgentIcons: { type: 'boolean', title: 'Показывать иконки субагентов' },
    } },
    values: store.getPanelSettings(),
  },
}));
server.registerTool(settingsCapability.updateTool, {
  title: 'Изменить настройки Task Plan',
  inputSchema: z.strictObject({ set: panelSettingsValues }),
  outputSchema: z.object({ values: panelSettingsValues }),
  annotations: { ...panelReadAnnotations, readOnlyHint: false },
  _meta: { ui: { visibility: ['app'] } },
}, ({ set: values }) => store.run(plans, () => {
  if (store.getPanelSettings().showAgentIcons !== values.showAgentIcons) {
    store.setShowAgentIcons(values.showAgentIcons);
  }
  return { content: [], structuredContent: { values } };
}, { scopeThreadId: null }));
registerAppTool(server, 'ensure_task_plan_panel', {
  title: 'Reuse active Task Plan', description: 'Always call this before opening Task Plan. Never renders UI. If active/opening, reuse the existing panel. Only when should_open=true call open_task_plan_panel with the returned open_token.',
  inputSchema: {}, annotations: panelReadAnnotations,
  _meta: { ui: { visibility: ['model', 'app'] } },
}, async (_args, extra) => {
  const threadId = hostThreadId(extra);
  const state = threadId ? store.claimPanelOpen(panelScope(threadId)) : { active: false, opening: false, should_open: false };
  return { structuredContent: { thread_id: threadId, ...state }, content: [{ type: 'text', text: state.should_open
    ? 'Call open_task_plan_panel once with the returned open_token.' : state.active ? 'Панель этого чата уже открыта.'
      : state.opening ? 'Панель этого чата уже открывается.' : 'Открой панель через меню этого чата.' }] };
});
registerAppTool(server, 'open_task_plan_panel', {
  title: 'План этого чата', description: 'Show the missing live plan inline in the conversation ONLY after ensure_task_plan_panel returned should_open=true. Pass its one-use open_token. Never automatically open a separate tab. Never call when the plan view is active or opening.',
  inputSchema: { open_token: z.string().uuid() }, annotations: panelReadAnnotations,
  _meta: { ui: { resourceUri: panelUri, visibility: ['model', 'app'] }, 'openai/outputTemplate': panelUri,
    'openai/ui': { preferredModelDisplayMode: 'inline' } },
}, async ({ open_token: token }, extra) => {
  const threadId = hostThreadId(extra);
  if (!threadId || !store.consumePanelOpen(panelScope(threadId), token)) throw new Error('Call ensure_task_plan_panel first; no new panel is needed or the opening token expired.');
  return chatPanelResult(extra);
});
registerAppTool(server, 'show_current_task_plan', {
  title: 'Показать план этого чата',
  description: 'Open a fresh live inline view of the current chat’s existing plan only when the user explicitly asks to show it. No token is needed. The chat comes from Codex metadata. This does not create, revise, or replace a plan.',
  inputSchema: z.strictObject({}), annotations: panelReadAnnotations,
  _meta: { ui: { resourceUri: panelUri, visibility: ['model', 'app'] }, 'openai/outputTemplate': panelUri,
    'openai/ui': { preferredModelDisplayMode: 'inline' } },
}, async (_args, extra) => {
  const result = chatPanelResult(extra);
  result.structuredContent.explicit_view = true;
  return result;
});
registerAppTool(server, 'render_task_plan_panel', {
  title: 'План этого чата', description: 'Conversation menu entrypoint for Task Plan. Models use open_task_plan_panel instead.',
  inputSchema: {}, annotations: panelReadAnnotations,
  _meta: { ui: { resourceUri: panelUri, visibility: ['app'] }, 'openai/outputTemplate': panelUri,
    'openai/ui': { entrypoints: [{ type: 'thread' }], preferredModelDisplayMode: 'fullscreen' } },
}, async (_args, extra) => chatPanelResult(extra));
registerAppTool(server, 'get_chat_task_plan', {
  description: 'Read only the current host chat\'s plan. Chat identity comes from Codex metadata, never from UI arguments.',
  inputSchema: { plan_id: z.string().uuid().optional(), instance_id: z.string().uuid().optional(), tab: z.boolean().optional() }, annotations: panelReadAnnotations, _meta: { ui: { visibility: ['app'] } },
}, async ({ plan_id: planId, instance_id: instanceId, tab }, extra) => {
  const threadId = hostThreadId(extra);
  const latest = latestChatPlan(plans, threadId);
  if (planId && latest?.id !== planId) {
    const prior = plans.get(planId);
    return chatPanelResult(extra, prior && !prior.parentPlanId && prior.status === 'completed'
      && planThreadId(prior, plans) === threadId ? prior : null);
  }
  if (threadId && instanceId && !store.touchPanel(panelScope(threadId, latest), instanceId, tab)) {
    return { structuredContent: { panel: true, thread_id: threadId, plan: null, panel_duplicate: true },
      content: [{ type: 'text', text: 'Панель этого чата уже открыта.' }] };
  }
  return chatPanelResult(extra);
});
registerAppTool(server, 'release_task_plan_panel', {
  description: 'Release this mounted panel instance when its tab closes.',
  inputSchema: { instance_id: z.string().uuid() },
  annotations: { ...panelReadAnnotations, readOnlyHint: false }, _meta: { ui: { visibility: ['app'] } },
}, async ({ instance_id: instanceId }, extra) => {
  const threadId = hostThreadId(extra);
  if (threadId) store.releasePanel(threadId, instanceId);
  return { structuredContent: { released: true }, content: [] };
});
registerAppTool(server, 'ack_task_plan_panel', {
  description: 'Record the UI revision rendered in one mounted chat panel.',
  inputSchema: { instance_id: z.string().min(1).max(80), plan_id: z.string().uuid().optional(), revision: z.number().int().nonnegative().optional(), counter: z.string().max(40) },
  annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false, idempotentHint: true },
  _meta: { ui: { visibility: ['app'] } },
}, async (value, extra) => {
  const threadId = hostThreadId(extra);
  if (!threadId) throw new Error('Chat identity is unavailable.');
  if (value.plan_id && planThreadId(requirePlan(value.plan_id), plans) !== threadId) throw new Error('The rendered plan belongs to another chat.');
  store.recordPanelReceipt(threadId, value);
  return { structuredContent: { acknowledged: true }, content: [] };
});
registerAppTool(server, 'get_task_plan_panel_status', {
  description: 'Read rendering confirmations for the current chat\'s Task Plan panel.',
  inputSchema: {}, annotations: panelReadAnnotations, _meta: { ui: { visibility: ['app', 'model'] } },
}, async (_args, extra) => {
  const threadId = hostThreadId(extra);
  return { structuredContent: { thread_id: threadId, ...(threadId ? store.panelPresence(panelScope(threadId)) : { active: false, opening: false, instance_id: null }),
    receipts: threadId ? store.panelReceipts(threadId) : [] }, content: [] };
});

registerAppTool(server, 'publish_completed_task_plan', {
  title: 'Итог плана',
  description: 'Save a completed root as a final card in the conversation, independently of live storage. Use only when the user explicitly requests a final card; do not call automatically at completion.',
  inputSchema: { plan_id: z.string().uuid() }, annotations: panelReadAnnotations,
  _meta: { ui: { resourceUri: archiveUri, visibility: ['model', 'app'] }, 'openai/outputTemplate': archiveUri,
    'openai/ui': { preferredModelDisplayMode: 'inline' } },
}, async ({ plan_id: planId }, extra) => {
  const threadId = hostThreadId(extra);
  const plan = requirePlan(planId);
  if (!threadId || planThreadId(plan, plans) !== threadId || plan.parentPlanId || plan.status !== 'completed') {
    throw new Error('Only a completed root plan of this chat can be published.');
  }
  return {
    structuredContent: { panel: true, thread_id: threadId, settings: store.getPanelSettings(),
      plan: { ...snapshot(plan), emoji: planEmoji(plan.id) } },
    content: [{ type: 'text', text: 'Итог плана сохранён в диалоге.' }],
  };
});

registerAppTool(server, 'ack_completed_task_plan', {
  description: 'Confirm that Codex delivered and rendered a completed card.',
  inputSchema: { plan_id: z.string().uuid() },
  annotations: { ...panelReadAnnotations, readOnlyHint: false },
  _meta: { ui: { visibility: ['app'] } },
}, async ({ plan_id: id }, extra) => {
  const thread = hostThreadId(extra);
  const plan = plans.get(id);
  if (!thread || (plan && (plan.parentPlanId || plan.status !== 'completed' || planThreadId(plan, plans) !== thread))) {
    throw new Error('Invalid completed plan receipt.');
  }
  if (plan) plan.archiveRendered = true;
  return { structuredContent: { acknowledged: true }, content: [] };
});

async function panelHtml(archive = false) {
  const [html, sdk, bridge] = await Promise.all([
    readFile(join(root, 'panel.html'), 'utf8'),
    readFile(join(root, 'node_modules/@modelcontextprotocol/ext-apps/dist/src/app-with-deps.js'), 'utf8'),
    readFile(join(root, 'panel-bridge.js'), 'utf8'),
  ]);
  const appClass = sdk.match(/(\w+) as App[},]/)?.[1];
  if (!appClass) throw new Error('The MCP Apps SDK does not export App.');
  return html.replace('/*__WORK_CATEGORY_ICONS__*/ {}', () => JSON.stringify(categoryIcons).replaceAll('<', '\\u003c'))
    .replace('/*__PANEL_BRIDGE__*/', () => (sdk + '\n' + bridge.replace('__PANEL_APP_CLASS__', appClass).replace('__TASK_PLAN_ARCHIVE__', String(archive))).replaceAll('</script', '<\\/script'));
}
registerAppResource(server, 'Task Plan — completed', archiveUri,
  { description: 'Immutable final plan rendered from the conversation tool result.' }, async () => ({
    contents: [{ uri: archiveUri, mimeType: RESOURCE_MIME_TYPE, text: await panelHtml(true),
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: false },
        'openai/ui': { availableDisplayModes: ['inline'], preferredDisplayMode: 'inline' }, 'openai/widgetMinFrameHeight': 0 } }],
  }));
// Keep the previous resource resolvable for live cards saved in chat history.
for (const uri of [panelUri, 'ui://codex-task-plan/chat-panel-v19.html', 'ui://codex-task-plan/chat-panel-v18.html', 'ui://codex-task-plan/chat-panel-v17.html', 'ui://codex-task-plan/chat-panel-v16.html', 'ui://codex-task-plan/chat-panel-v15.html', 'ui://codex-task-plan/chat-panel-v14.html', 'ui://codex-task-plan/chat-panel-v13.html', 'ui://codex-task-plan/chat-panel-v12.html', 'ui://codex-task-plan/chat-panel-v11.html', 'ui://codex-task-plan/chat-panel-v10.html', 'ui://codex-task-plan/chat-panel-v9.html']) {
  registerAppResource(server, 'Task Plan — current chat', uri,
    { description: 'Live Task Plan panel scoped to its host conversation.' }, async () => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE,
      text: await panelHtml(), _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: false },
        'openai/ui': { availableDisplayModes: ['fullscreen', 'inline'], preferredDisplayMode: 'inline' }, 'openai/widgetMinFrameHeight': 0 },
    }] }));
}

registerAppTool(
  server,
  "cancel_task_plan",
  {
    title: "Cancel task plan",
    description: "Mark a task plan as cancelled when the work is abandoned rather than completed.",
    inputSchema: { plan_id: z.string().uuid() },
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    _meta: {
      "openai/toolInvocation/invoking": "Cancelling task plan…",
      "openai/toolInvocation/invoked": "Task plan cancelled",
    },
  },
  async ({ plan_id: planId }) => {
    const plan = requirePlan(planId);
    if (plan.status === "cancelled") return resultFor(plan, `Task plan ${plan.id} is already cancelled.`, {}, null, true);
    plan.status = "cancelled";
    plan.completedAt = new Date().toISOString();
    touch(plan);
    propagatePlanProgress(plan);
    return resultFor(plan, `Cancelled task plan ${plan.id}.`, {}, null, true);
  },
);

await server.connect(new StdioServerTransport());
