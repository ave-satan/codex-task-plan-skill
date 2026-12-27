import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = await mkdtemp(join(tmpdir(), 'task-plan profiles-'));
const thread = randomUUID();

async function install(profile, name = 'task-plan') {
  const plugin = join(profile, 'plugins', 'cache', 'test', name, '1.0.0');
  await mkdir(plugin, { recursive: true });
  for (const file of await readdir(root)) {
    if (file.endsWith('.mjs') || ['hooks', 'assets', 'panel.html', 'panel-bridge.js'].includes(file)) {
      await cp(join(root, file), join(plugin, file), { recursive: true });
    }
  }
  await symlink(join(root, 'node_modules'), join(plugin, 'node_modules'), 'junction');
  return plugin;
}

async function exercise(plugin, title, profile, overrides = {}, host = profile, plans = join(profile, 'task-plan', 'plans.sqlite')) {
  const env = { HOME: fixture, USERPROFILE: fixture, CODEX_THREAD_ID: thread, ...overrides };
  await mkdir(host, { recursive: true });
  const goals = new DatabaseSync(join(host, 'goals_1.sqlite'));
  const state = new DatabaseSync(join(host, 'state_5.sqlite'));
  const client = new Client({ name: 'profile-smoke', version: '1' });
  try {
    goals.exec('CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY, goal_id TEXT, objective TEXT, status TEXT)');
    goals.prepare('INSERT INTO thread_goals VALUES(?,?,?,?)').run(thread, randomUUID(), title, 'active');
    state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, agent_path TEXT, source TEXT)');
    const agent = randomUUID();
    state.prepare('INSERT INTO threads VALUES(?,?,?)').run(agent, '/root/probe',
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: thread } } }));
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(plugin, 'server.mjs')], cwd: fixture, env,
    }));
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args, _meta: { thread_id: thread } });
      assert.ok(!result.isError, JSON.stringify(result));
      return result.structuredContent;
    }
    const { plan_id } = await call('create_task_plan', { title, steps: ['Delegate', 'Check'], thread_id: thread });
    goals.exec("UPDATE thread_goals SET status='paused'");
    assert.equal((await call('get_task_plan', { plan_id })).plan.goal.status, 'paused', title);
    goals.exec("UPDATE thread_goals SET status='active'");
    for (const step_id of ['step-1', 'step-2']) {
      await call('update_task_plan_step', { plan_id, step_id, status: 'completed' });
    }
    const finished = (await call('get_task_plan', { plan_id })).plan;
    assert.equal(finished.status, 'completed');
    assert.equal(finished.goal.state, 'linked');
    assert.equal(finished.goal.status, 'active');
    const hook = spawnSync(process.execPath, [join(plugin, 'hooks/subagent-lifecycle.mjs')], {
      env, cwd: fixture, timeout: 5000, encoding: 'utf8',
      input: JSON.stringify({ session_id: thread, hook_event_name: 'PostToolUse',
        tool_name: 'spawn_agent', tool_use_id: randomUUID(), tool_response: { task_name: '/root/probe' } }),
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.doesNotMatch(hook.stderr, /tracking unavailable/);
    const store = new DatabaseSync(plans, { readOnly: true });
    try {
      assert.deepEqual(store.prepare('SELECT id FROM plans').all().map(row => row.id), [plan_id]);
      assert.equal(store.prepare('SELECT agent_id FROM named_runs').get()?.agent_id, agent);
    } finally {
      store.close();
    }
  } finally {
    await client.close();
    state.close();
    goals.close();
  }
}

try {
  const first = join(fixture, 'first'), second = join(fixture, 'second');
  const plugin = await install(first);
  const secondPlugin = await install(second);
  await Promise.all([exercise(plugin, 'First', first), exercise(secondPlugin, 'Second', second)]);
  const empty = join(fixture, 'empty');
  await exercise(await install(empty), 'Empty variables', empty, { CODEX_HOME: '', CODEX_SQLITE_HOME: '' });
  const explicit = join(fixture, 'explicit');
  await exercise(plugin, 'Explicit home', explicit, { CODEX_HOME: explicit });
  const split = join(fixture, 'split'), host = join(fixture, 'sqlite');
  await exercise(plugin, 'Split', split, { CODEX_HOME: split, CODEX_SQLITE_HOME: host }, host);
  const custom = join(fixture, 'custom.sqlite'), other = join(fixture, 'other');
  await exercise(plugin, 'Custom store', first, { CODEX_SQLITE_HOME: other, TASK_PLAN_DB: custom }, other, custom);
  await exercise(await install(first, 'different-plugin'), 'Fallback', join(fixture, '.codex'));
  console.log('Profile smoke passed');
} finally {
  await rm(fixture, { recursive: true, force: true });
}
