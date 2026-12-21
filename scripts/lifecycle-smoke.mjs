import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = await mkdtemp(join(tmpdir(), 'task-plan-lifecycle-'));
const chat = randomUUID(), otherChat = randomUUID();
const env = { ...process.env, CODEX_HOME: fixture, CODEX_SQLITE_HOME: fixture, CODEX_THREAD_ID: chat,
  TASK_PLAN_DB: join(fixture, 'plans.sqlite'), TASK_PLAN_PRESENTATION: 'panel' };
const client = new Client({ name: 'lifecycle-smoke', version: '1' });

async function call(thread_id, name, args = {}) {
  const result = await client.callTool({ name, arguments: args, _meta: { thread_id, threadId: thread_id } });
  assert.ok(!result.isError, JSON.stringify(result));
  return result.structuredContent;
}

function hook(session_id, event) {
  const result = spawnSync(process.execPath, [join(root, 'hooks/subagent-lifecycle.mjs')], {
    env, encoding: 'utf8', input: JSON.stringify({ session_id, ...event }), timeout: 5000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.doesNotMatch(result.stderr, /tracking unavailable/);
  assert.deepEqual(JSON.parse(result.stdout), {});
}

function worker(session, task, agent_id) {
  const task_name = '/root/' + task;
  const parentTurn = randomUUID();
  const post = (tool_name, tool_input, tool_response) => hook(session, {
    hook_event_name: 'PostToolUse', turn_id: parentTurn, tool_use_id: randomUUID(), tool_name, tool_input, tool_response,
  });
  return {
    assign: plan_id => call(session, 'update_task_plan_step', {
      plan_id, step_id: 'step-1', status: 'in_progress',
      agents: [{ name: 'backend', task_name, category: 'implementation', status: 'working' }],
    }),
    spawn: () => post('collaborationspawn_agent', { task_name: task, agent_type: 'backend', message: 'test' }, JSON.stringify({ task_name })),
    followup: () => post('collaborationfollowup_task', { target: task, message: 'continue' }, ''),
    start: turn_id => hook(session, { hook_event_name: 'SubagentStart', turn_id, agent_id, agent_type: 'backend' }),
    stop: turn_id => hook(session, { hook_event_name: 'SubagentStop', turn_id, agent_id, agent_type: 'backend', stop_hook_active: false }),
    async expect(status, reason) {
      const { plan } = await call(session, 'get_chat_task_plan');
      assert.deepEqual(plan.steps[0].agents, [{ name: 'backend', task_name, category: 'implementation', status }], reason);
    },
  };
}

try {
  const db = new DatabaseSync(join(fixture, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, agent_path TEXT, source TEXT)');
  function register(session, task) {
    const id = randomUUID();
    const source = JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: session } } });
    db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(id, '/root/' + task, source);
    return worker(session, task, id);
  }
  const probe = register(chat, 'probe');
  const other = register(otherChat, 'probe');
  const replacement = register(chat, 'replacement');
  db.close();

  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server.mjs')], cwd: root, env }));
  const plan = { title: 'Lifecycle', steps: ['Delegate', 'Finish'] };
  const { plan_id } = await call(chat, 'create_task_plan', plan);
  const otherPlan = await call(otherChat, 'create_task_plan', plan);
  const first = '01a297f4-27ce-7293-9ad8-65a27ea39da6';
  const second = '01a297f4-2adc-7d23-b80f-11f79e76e6b5';
  const parallel = randomUUID();
  other.spawn();
  other.start(parallel);
  await other.assign(otherPlan.plan_id);

  probe.spawn();
  probe.start(first);
  probe.stop(first);
  await probe.assign(plan_id);
  await probe.expect('completed', 'Stop before assignment must survive late binding');
  await other.expect('working', 'Same task path in a different chat');

  // Desktop emits no second SubagentStart for followup_task.
  probe.followup();
  await probe.expect('working', 'Follow-up reactivates the assignment');
  probe.stop(first);
  await probe.expect('working', 'Delayed duplicate stop belongs to the previous run');
  probe.stop(second);
  await probe.expect('completed', 'A new turn stops the follow-up');
  await other.expect('working', 'Follow-up stop stays in the parent chat');

  probe.stop('01a297f4-2b12-7d23-b80f-11f79e76e6b5');
  probe.followup();
  await probe.expect('completed', 'Fast child stop can precede the follow-up tool result');
  probe.followup();
  probe.stop(first);
  probe.stop(second);
  await probe.expect('working', 'Older turns cannot stop a later assignment');
  probe.stop('01a297f4-2c12-7d23-b80f-11f79e76e6b5');
  await probe.expect('completed', 'Later assignment finishes independently');
  const third = randomUUID();
  replacement.spawn();
  replacement.start(third);
  await replacement.assign(plan_id);
  probe.followup();
  probe.stop(randomUUID());
  await replacement.expect('working', 'The old worker cannot complete its replacement');
  replacement.stop(third);
  await replacement.expect('completed', 'The replacement has its own lifecycle');

  await call(chat, 'cancel_task_plan', { plan_id });
  const closed = (await call(chat, 'get_chat_task_plan')).plan;
  assert.equal(closed, null, 'Cancelled plans disappear from the panel');
  replacement.followup();
  assert.deepEqual((await call(chat, 'get_chat_task_plan')).plan, closed, 'Closed plan ignores follow-up');
  other.stop(parallel);
  await other.expect('completed', 'Independent stop in the second chat');
  await call(otherChat, 'update_task_plan_step', { plan_id: otherPlan.plan_id, step_id: 'step-1', status: 'completed' });
  other.followup();
  await other.expect('completed', 'Follow-up cannot reopen a closed step');
  const storage = new DatabaseSync(env.TASK_PLAN_DB, { readOnly: true });
  assert.equal(storage.prepare('SELECT count(*) AS n FROM named_runs WHERE plan_id IS NOT NULL').get().n, 0);
  storage.close();
  console.log('Task Plan lifecycle smoke passed');
} finally {
  await client.close();
  await rm(fixture, { recursive: true, force: true });
}
