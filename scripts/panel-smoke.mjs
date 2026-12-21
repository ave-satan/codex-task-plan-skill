import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = new URL('../', import.meta.url).pathname;
const fixture = await mkdtemp(join(tmpdir(), 'task-plan-chat-panel-'));
const database = join(fixture, 'plans.sqlite');
const chatA = randomUUID(), chatB = randomUUID(), emptyChat = randomUUID();
async function connect() {
  const client = new Client({ name: 'chat-panel-isolation', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server.mjs')], cwd: root,
    env: { ...process.env, TASK_PLAN_DB: database, CODEX_SQLITE_HOME: fixture, CODEX_THREAD_ID: chatA,
      TASK_PLAN_PRESENTATION: 'panel', TASK_PLAN_COMPANION_SOCKET: join(fixture, 'must-not-launch.sock'), TASK_PLAN_COMPANION_AUTOSTART: '1' } }));
  return client;
}
let client = await connect();
let writer = await connect();
async function raw(name, args = {}, thread = chatA, target = client, metadata) {
  return target.callTool({ name, arguments: args,
    ...(thread || metadata ? { _meta: metadata ?? { thread_id: thread, threadId: thread } } : {}) });
}
async function call(name, args = {}, thread = chatA, target = client) {
  const response = await raw(name, args, thread, target);
  assert.ok(!response.isError, JSON.stringify(response));
  return response.structuredContent;
}
const read = (thread = chatA) => call('get_chat_task_plan', {}, thread);
try {
  const tools = (await client.listTools()).tools;
  const entry = tools.find(tool => tool.name === 'render_task_plan_panel');
  assert.deepEqual(entry._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
  assert.equal(entry._meta['openai/ui'].preferredModelDisplayMode, 'fullscreen');
  assert.deepEqual(entry._meta.ui.visibility, ['app']);
  const explicitView = tools.find(tool => tool.name === 'show_current_task_plan');
  assert.equal(explicitView._meta.ui.resourceUri, entry._meta.ui.resourceUri);
  assert.equal(explicitView._meta['openai/ui'].preferredModelDisplayMode, 'inline');
  assert.equal(explicitView._meta['openai/ui'].entrypoints, undefined);
  assert.deepEqual(explicitView.inputSchema.properties ?? {}, {});
  assert.equal(explicitView.annotations.readOnlyHint, true);
  const opener = tools.find(tool => tool.name === 'open_task_plan_panel');
  assert.equal(opener._meta['openai/ui'].preferredModelDisplayMode, 'inline', 'Automatic rendering stays in the conversation');
  assert.equal(opener._meta['openai/ui'].entrypoints, undefined, 'Manual tab entrypoint stays separate');
  assert.ok(!tools.find(tool => tool.name === 'ensure_task_plan_panel')._meta?.ui?.resourceUri,
    'Presence check must never attach a UI resource');
  assert.deepEqual(tools.find(tool => tool.name === 'get_chat_task_plan')._meta.ui.visibility, ['app']);
  assert.ok(!tools.some(tool => ['show_task_plan','record_task_plan_output','set_companion_focus_mode'].includes(tool.name)));

  const a = await call('create_task_plan', { title: 'Chat A private plan', steps: ['A first', 'A second'], thread_id: chatA });
  const b = await call('create_task_plan', { title: 'Chat B private plan', steps: ['B first', 'B second'] }, chatB);
  assert.equal((await read(chatA)).plan.id, a.plan_id);
  assert.equal((await read(chatB)).plan.id, b.plan_id);
  const firstOpen = await raw('ensure_task_plan_panel');
  assert.equal(firstOpen.structuredContent.should_open, true);
  assert.equal(firstOpen._meta?.ui?.resourceUri, undefined);
  const token = firstOpen.structuredContent.open_token;
  assert.ok(token);
  assert.equal((await raw('open_task_plan_panel', { open_token: token }, chatB)).isError, true, 'Opening token is chat-scoped');
  assert.equal((await call('open_task_plan_panel', { open_token: token })).plan.id, a.plan_id);
  assert.equal((await raw('open_task_plan_panel', { open_token: token })).isError, true, 'Opening token is single-use');
  const pendingOpen = await raw('ensure_task_plan_panel');
  assert.equal(pendingOpen.structuredContent.should_open, false);
  assert.equal(pendingOpen._meta?.ui?.resourceUri, undefined);
  const instance = randomUUID();
  await call('get_chat_task_plan', { instance_id: instance });
  const reusedOpen = await raw('ensure_task_plan_panel');
  assert.equal(reusedOpen.structuredContent.active, true);
  assert.equal(reusedOpen.structuredContent.should_open, false);
  assert.equal(reusedOpen._meta?.ui?.resourceUri, undefined);
  for (let i = 0; i < 2; i++) {
    const shown = await call('show_current_task_plan');
    assert.equal(shown.explicit_view, true);
    assert.equal(shown.plan.id, a.plan_id);
    assert.equal(shown.plan.revision, a.plan.revision);
    assert.equal(shown.thread_id, chatA);
    assert.ok(shown.storeVersion);
  }
  assert.equal((await call('get_task_plan_panel_status')).instance_id, instance);
  assert.equal((await call('show_current_task_plan', {}, chatB)).plan.id, b.plan_id);
  assert.equal((await raw('show_current_task_plan', { thread_id: chatB })).isError, true);
  const emptyView = await call('show_current_task_plan', {}, emptyChat);
  assert.equal(emptyView.plan, null);
  assert.equal(emptyView.thread_id, emptyChat);
  const unboundView = await call('show_current_task_plan', {}, null);
  assert.equal(unboundView.plan, null);
  assert.equal(unboundView.thread_id, null);
  assert.match(unboundView.message, /не передал ID/);
  const conflicted = await raw('show_current_task_plan', {}, null, client, { threadId: chatA, thread_id: chatB });
  assert.equal(conflicted.structuredContent.plan, null);
  assert.equal(conflicted.structuredContent.thread_id, null);
  const duplicate = await call('get_chat_task_plan', { instance_id: randomUUID() });
  assert.equal(duplicate.panel_duplicate, true);
  const tabInstance = randomUUID();
  assert.equal((await call('get_chat_task_plan', { instance_id: tabInstance, tab: true })).plan.id, a.plan_id,
    'An inline card and a tab can display the same plan');
  assert.equal((await call('get_chat_task_plan', { instance_id: randomUUID(), tab: true })).panel_duplicate, true);
  await call('release_task_plan_panel', { instance_id: tabInstance });
  assert.equal((await call('get_task_plan_panel_status')).instance_id, instance);
  await call('release_task_plan_panel', { instance_id: instance }, chatB);
  assert.equal((await call('get_task_plan_panel_status')).active, true, 'Another chat cannot release this panel');
  await call('release_task_plan_panel', { instance_id: instance });
  assert.equal((await call('get_task_plan_panel_status')).active, false);
  assert.equal((await raw('ensure_task_plan_panel')).structuredContent.should_open, true);
  const separateChat = randomUUID();
  const tabOnly = randomUUID();
  await call('get_chat_task_plan', { instance_id: tabOnly, tab: true }, separateChat);
  const reservation = await call('ensure_task_plan_panel', {}, separateChat);
  assert.equal(reservation.should_open, true, 'A tab cannot suppress an inline card');
  await call('get_chat_task_plan', { instance_id: tabOnly, tab: true }, separateChat);
  await call('open_task_plan_panel', { open_token: reservation.open_token }, separateChat);
  const switchChat = randomUUID();
  const open = () => call('ensure_task_plan_panel', {}, switchChat);
  const create = title => call('create_task_plan', { title, steps: ['One', 'Two'] }, switchChat);
  const poll = (instance_id, plan_id, tab = false) =>
    call('get_chat_task_plan', { instance_id, plan_id, tab }, switchChat);
  const first = await create('First');
  const moving = randomUUID(), otherCard = randomUUID();
  await poll(moving, first.plan_id);
  await poll(moving, first.plan_id, true);
  assert.equal((await open()).should_open, true, 'A transferred instance leaves no stale lease');
  assert.equal((await poll(otherCard, first.plan_id)).plan.id, first.plan_id);
  assert.equal((await poll(moving, first.plan_id)).panel_duplicate, true);
  assert.equal((await poll(randomUUID(), first.plan_id, true)).panel_duplicate, true);
  for (const step_id of ['step-1', 'step-2']) {
    await call('update_task_plan_step', {plan_id:first.plan_id, step_id, status:'completed'}, switchChat, writer);
  }
  const second = await create('Second');
  const nextOpen = await open();
  assert.equal(nextOpen.should_open, true, 'Previous mounted card cannot suppress another plan');
  for (const [id, tab] of [[moving, true], [otherCard, false]]) {
    const final = await poll(id, first.plan_id, tab);
    assert.equal(final.plan.id, first.plan_id);
    assert.equal(final.plan.status, 'completed');
    await call('release_task_plan_panel', {instance_id:id}, switchChat);
  }
  assert.equal((await poll(randomUUID(), b.plan_id)).plan, null, 'Pinned lookup respects chat ownership');
  assert.equal((await call('open_task_plan_panel', {open_token:nextOpen.open_token}, switchChat)).plan.id, second.plan_id);
  const fresh = await create('Third');
  const obsolete = await open();
  assert.ok(obsolete.open_token);
  await create('Fourth');
  assert.equal((await raw('open_task_plan_panel', {open_token:obsolete.open_token}, switchChat)).isError, true);
  assert.equal((await poll(randomUUID(), fresh.plan_id)).plan, null, 'Do not revive superseded active work');
  const raceChat = randomUUID();
  const racers = await Promise.all([raw('ensure_task_plan_panel', {}, raceChat), raw('ensure_task_plan_panel', {}, raceChat, writer)]);
  assert.equal(racers.filter(result => result.structuredContent.should_open).length, 1, 'Concurrent openers must emit exactly one UI resource');
  assert.equal((await read(emptyChat)).plan, null);
  assert.equal((await read(null)).plan, null, 'A shared process env must never select a chat');
  assert.equal((await read(null)).thread_id, null);
  for (const metadata of [{ thread_id: chatA, threadId: chatB }, { thread_id: 'invalid' }, { thread_id: chatA, threadId: null }]) {
    const result = await raw('get_chat_task_plan', {}, null, client, metadata);
    assert.equal(result.structuredContent.plan, null);
    assert.equal(result.structuredContent.thread_id, null);
  }
  assert.equal((await call('get_chat_task_plan', { thread_id: chatB }, chatA)).plan.id, a.plan_id, 'UI arguments cannot select another chat');
  assert.equal((await raw('create_task_plan', { title: 'Mismatched binding', steps: ['One', 'Two'], thread_id: chatB })).isError, true);
  assert.equal((await raw('get_task_plan', { plan_id: a.plan_id, thread_id: chatB }, chatB)).isError, true);

  for (const [name, args] of [
    ['update_task_plan_step', { step_id: 'step-1', status: 'completed' }],
    ['revise_task_plan', { title: 'Foreign rename' }],
    ['cancel_task_plan', {}],
  ]) {
    for (const identity of [chatB, null]) {
      assert.equal((await raw(name, { plan_id: a.plan_id, ...args }, identity)).isError, true, name);
    }
  }

  assert.equal((await raw('create_task_plan', { title: 'No host', steps: ['A','B'],
    parent_plan_id: a.plan_id, parent_step_id: 'step-1', thread_id: chatA }, null)).isError, true);

  const hookChat = randomUUID(), agent_id = randomUUID();
  const hook = (hook_event_name, turn_id = 'turn-1') => {
    const result = spawnSync(process.execPath, [join(root, 'hooks/subagent-lifecycle.mjs')], {
      env: { ...process.env, TASK_PLAN_DB: database },
      input: JSON.stringify({ hook_event_name, turn_id, agent_id, session_id: hookChat }),
    });
    assert.equal(result.status, 0);
  };
  const tracked = await call('create_task_plan', { title: 'Hook', steps: ['Worker','Main'] }, hookChat);
  const work = { plan_id: tracked.plan_id, status: 'in_progress' };
  hook('SubagentStart');
  await call('update_task_plan_step', { ...work, step_id: 'step-1', agents: [{name:'worker', agent_id, status:'working'}] }, hookChat);
  hook('SubagentStop', 'wrong-turn');
  assert.equal((await read(hookChat)).plan.steps[0].agents[0].status, 'working');
  hook('SubagentStop');
  assert.equal((await read(hookChat)).plan.steps[0].agents[0].status, 'completed');
  assert.equal((await raw('update_task_plan_step', { ...work, step_id:'step-2' }, hookChat)).isError, true);
  await call('update_task_plan_step', { ...work, step_id:'step-1', status:'completed' }, hookChat);
  await call('update_task_plan_step', { ...work, step_id:'step-2' }, hookChat);

  const before = await read(chatA);
  assert.deepEqual((await read(chatA)).storeVersion, before.storeVersion, 'Repeated reads must not advance the snapshot version');
  await call('update_task_plan_step', { plan_id: a.plan_id, step_id: 'step-1', status: 'in_progress', note: 'Updated from a separate MCP writer' }, chatA, writer);
  const changed = await read(chatA);
  assert.equal(changed.plan.steps[0].note, 'Updated from a separate MCP writer');
  assert.ok(changed.storeVersion.revision > before.storeVersion.revision);
  const bState = await read(chatB);
  assert.equal(bState.plan.id, b.plan_id);
  assert.equal(bState.plan.steps[0].note, '');


  const child = await call('create_task_plan', { title: 'A child', steps: ['Child one', 'Child two'], parent_plan_id: a.plan_id, parent_step_id: 'step-2' });
  assert.equal((await read(chatA)).plan.id, a.plan_id, 'A linked subplan must not replace its root in the panel');
  await call('update_task_plan_step', { plan_id: child.plan_id, step_id: 'step-1', status: 'completed' });
  assert.equal((await read(chatA)).plan.steps[1].childPlans[0].id, child.plan_id);
  assert.equal((await raw('create_task_plan', { title: 'Wrong parent', steps: ['One', 'Two'], parent_plan_id: b.plan_id, parent_step_id: 'step-1' })).isError, true);

  assert.equal((await raw('ack_task_plan_panel', { instance_id: 'wrong', plan_id: b.plan_id, revision: 1, counter: '0 из 2' })).isError, true);
  await call('ack_task_plan_panel', { instance_id: 'fixture-ui-only', plan_id: a.plan_id, revision: changed.plan.revision, counter: '0 из 2' });
  assert.equal((await call('get_task_plan_panel_status')).receipts.length, 1);
  assert.deepEqual((await call('get_task_plan_panel_status', {}, chatB)).receipts, []);

  const latest = await call('create_task_plan', { title: 'New A task', steps: ['Newest one', 'Newest two'] });
  assert.equal((await read()).plan.id, latest.plan_id);
  await call('update_task_plan_step', { plan_id: latest.plan_id, step_id: 'step-1', status: 'completed' });
  await call('update_task_plan_step', { plan_id: latest.plan_id, step_id: 'step-2', status: 'completed' });
  assert.equal((await read()).plan.status, 'completed');
  const archived = await call('publish_completed_task_plan', { plan_id: latest.plan_id });
  assert.equal(archived.plan.status, 'completed');
  assert.equal(archived.plan.finished, 2);
  assert.equal((await raw('publish_completed_task_plan', { plan_id: latest.plan_id }, chatB)).isError, true);
  assert.equal((await raw('ack_completed_task_plan', { plan_id: latest.plan_id }, chatB)).isError, true);
  const db = new DatabaseSync(database);
  const row = db.prepare('SELECT data FROM plans WHERE id=?').get(latest.plan_id);
  const expired = { ...JSON.parse(row.data), completedAt: new Date(Date.now() - 31_000).toISOString() };
  db.prepare('UPDATE plans SET data=? WHERE id=?').run(JSON.stringify(expired), latest.plan_id);
  assert.equal((await call('ack_completed_task_plan', { plan_id: latest.plan_id })).acknowledged, true, 'Expired receipts are harmless once the record is gone');
  assert.equal((await raw('publish_completed_task_plan', { plan_id: latest.plan_id })).isError, true, 'Cleanup does not wait for archive publication or acknowledgement');
  assert.equal((await read()).plan, null, 'Do not revive an older active plan after the newest plan expires');
  assert.equal(db.prepare('SELECT id FROM plans WHERE id=?').get(latest.plan_id), undefined, 'Expired root is physically removed');
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='companion_outbox'").get().n, 0);
  // Legacy roots used goalLink.threadId, without a separate owner field.
  const legacyB = JSON.parse(db.prepare('SELECT data FROM plans WHERE id=?').get(b.plan_id).data);
  delete legacyB.threadId;
  legacyB.goalLink = { threadId: chatB, expectedObjective: legacyB.title, goalId: null, state: 'waiting' };
  db.prepare('UPDATE plans SET data=? WHERE id=?').run(JSON.stringify(legacyB), b.plan_id);
  db.close();
  assert.equal((await read(chatB)).plan.id, b.plan_id);
  const persisted = await read(chatB);
  await client.close(); client = await connect();
  assert.equal((await read(chatB)).plan.id, b.plan_id);
  assert.deepEqual((await read(chatB)).storeVersion, persisted.storeVersion);

  const unbound = await call('create_task_plan', { title: 'Unbound legacy fixture', steps: ['One', 'Two'] }, null);
  assert.equal((await raw('get_task_plan', { plan_id: unbound.plan_id, thread_id: chatB }, chatA)).isError, true,
    'A host chat cannot bind an unbound plan to another chat through read arguments');
  assert.equal((await read(chatB)).plan.id, b.plan_id);
  await call('get_task_plan', { plan_id: unbound.plan_id, thread_id: chatA });
  assert.equal((await read(chatA)).plan.id, unbound.plan_id);

  const orphan = await call('create_task_plan', { title: 'Unbound cleanup', steps: ['One', 'Two'] }, null);
  for (const step_id of ['step-1', 'step-2']) {
    await call('update_task_plan_step', { plan_id: orphan.plan_id, step_id, status: 'completed' }, null);
  }
  const completed = await call('create_task_plan', { title: 'No final card', steps: ['Linked work', 'Finish'] }, emptyChat);
  const completedChild = await call('create_task_plan', { title: 'Child cleanup', steps: ['One', 'Two'], parent_plan_id: completed.plan_id, parent_step_id: 'step-1' }, emptyChat);
  for (const step_id of ['step-1', 'step-2']) {
    await call('update_task_plan_step', { plan_id: completedChild.plan_id, step_id, status: 'completed' }, emptyChat);
  }
  await call('update_task_plan_step', { plan_id: completed.plan_id, step_id: 'step-2', status: 'completed' }, emptyChat);
  assert.equal((await read(emptyChat)).plan.status, 'completed');
  const cancelled = await call('create_task_plan', { title: 'Cancelled cleanup', steps: ['One', 'Two'] }, emptyChat);
  await call('cancel_task_plan', { plan_id: cancelled.plan_id }, emptyChat);
  const cleanupDb = new DatabaseSync(database);
  for (const id of [orphan.plan_id, cancelled.plan_id, completed.plan_id]) {
    cleanupDb.prepare("UPDATE plans SET data=json_set(data,'$.completedAt',?) WHERE id=?")
      .run(new Date(Date.now() - 31_000).toISOString(), id);
  }
  const afterCleanup = await read(chatB);
  for (const id of [orphan.plan_id, cancelled.plan_id, completed.plan_id]) {
    assert.equal(cleanupDb.prepare('SELECT id FROM plans WHERE id=?').get(id), undefined);
  }
  assert.equal(cleanupDb.prepare('SELECT id FROM plans WHERE id=?').get(completedChild.plan_id), undefined, 'Completed root cleanup removes linked children without publishing a final card');
  assert.deepEqual((await read(chatB)).storeVersion, afterCleanup.storeVersion, 'Cleanup must not bump revision on unchanged reads');
  cleanupDb.close();

  const resource = await client.readResource({ uri: entry._meta.ui.resourceUri });
  for (const version of ['v9', 'v16', 'v17', 'v18', 'v19']) {
    const previousLiveResource = await client.readResource({ uri: 'ui://codex-task-plan/chat-panel-' + version + '.html' });
    assert.equal(previousLiveResource.contents[0].text, resource.contents[0].text,
      'Saved live cards must resolve to the current renderer');
  }
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(!resource.contents[0].text.includes('/*__PANEL_BRIDGE__*/'));
  assert.ok(!resource.contents[0].text.includes('/*__WORK_CATEGORY_ICONS__*/'));
  console.log(JSON.stringify({ passed: true, fixture, checks: ['repeated explicit inline views preserve the primary lease', 'host-derived chat isolation', 'unknown and conflicting chat identities', 'external writer visibility',
    'linked subplans', 'latest-plan selection and expiry', 'legacy ownership and restart persistence', 'chat-scoped receipts',
    'active and concurrent opener reuse', 'instance ownership and release', 'inline by default, tab on click', 'no companion or repeated inline cards'] }, null, 2));
} finally { await Promise.allSettled([client.close(), writer.close()]); await rm(fixture, { recursive: true, force: true }); }
