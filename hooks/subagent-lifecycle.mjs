import { readFileSync } from 'node:fs';
import { hostThreadId } from '../chat-panel.mjs';
import { openPlanStore } from '../plan-store.mjs';

const isIdentifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128;

try {
  const { session_id, agent_id, turn_id, hook_event_name } = JSON.parse(readFileSync(0, 'utf8'));
  const threadId = hostThreadId({ _meta: { thread_id: session_id } });
  if (threadId && isIdentifier(agent_id) && isIdentifier(turn_id)
      && (hook_event_name === 'SubagentStart' || hook_event_name === 'SubagentStop')) {
    openPlanStore({ busyTimeout: 500 }).recordSubagentLifecycle(threadId, agent_id, turn_id, hook_event_name);
  }
} catch (error) {
  // Tracking is advisory. A failed hook must leave manual status available.
  process.stderr.write(`Task Plan subagent tracking unavailable: ${error.code ?? 'invalid event or store'}\n`);
}

process.stdout.write('{}\n');
