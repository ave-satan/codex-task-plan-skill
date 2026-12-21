import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hostThreadId } from '../chat-panel.mjs';
import { openPlanStore } from '../plan-store.mjs';

const isIdentifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128;

// PostToolUse returns a path, while lifecycle events identify the child by UUID.
function resolveAgent(threadId, path) {
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true });
  try {
    const query = db.prepare(`SELECT id FROM threads WHERE agent_path=?
      AND json_extract(CASE WHEN json_valid(source) THEN source ELSE '{}' END,
        '$.subagent.thread_spawn.parent_thread_id')=? LIMIT 2`);
    const delay = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < 9; attempt++) {
      if (attempt) Atomics.wait(delay, 0, 0, 100);
      const rows = query.all(path, threadId);
      if (rows.length) return rows.length === 1 ? rows[0].id : null;
    }
  } finally {
    db.close();
  }
}

function trackTool(threadId, event) {
  const { tool_name, tool_input, tool_use_id, tool_response } = event;
  const tool = tool_name?.replace(/^collaboration[.:/]?/, '');
  if (!['spawn_agent', 'followup_task'].includes(tool) || !isIdentifier(tool_use_id)) return;
  let path;
  if (tool === 'spawn_agent') {
    const result = typeof tool_response === 'string' ? JSON.parse(tool_response) : tool_response;
    if (result?.error || !result?.task_name) return;
    path = result.task_name;
  } else {
    // Successful followup_task returns an empty string on both supported hosts.
    if (tool_response !== '') return;
    path = tool_input?.target;
  }
  if (!isIdentifier(path) || !/^(?:\/root\/)?[a-z0-9_]+$/.test(path)) return;
  if (!path.startsWith('/')) path = '/root/' + path;
  const agentId = resolveAgent(threadId, path);
  if (isIdentifier(agentId)) {
    openPlanStore({ busyTimeout: 500 }).recordAgentTool(threadId, path, agentId, tool, tool_use_id);
  }
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const { session_id, agent_id, turn_id, hook_event_name } = event;
  const threadId = hostThreadId({ _meta: { thread_id: session_id } });
  if (threadId && hook_event_name === 'PostToolUse') {
    trackTool(threadId, event);
  } else if (threadId && isIdentifier(agent_id) && isIdentifier(turn_id)
      && (hook_event_name === 'SubagentStart' || hook_event_name === 'SubagentStop')) {
    openPlanStore({ busyTimeout: 500 }).recordSubagentLifecycle(threadId, agent_id, turn_id, hook_event_name);
  }
} catch (error) {
  // Tracking is advisory. A failed hook must leave manual status available.
  process.stderr.write(`Task Plan subagent tracking unavailable: ${error.code ?? 'invalid event or store'}\n`);
}

process.stdout.write('{}\n');
