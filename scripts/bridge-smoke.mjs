import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';

const source = (await readFile(new URL('../panel-bridge.js', import.meta.url), 'utf8'))
  .replace('__PANEL_APP_CLASS__', 'FixtureApp');
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
async function mount(mode, delayed = false, initial = {}, archive = false) {
  const thread = randomUUID(), id = randomUUID();
  let current = { panel: true, thread_id: thread, plan: { id, revision: 1, status: 'active', steps: [] },
    storeVersion: { generation: randomUUID(), revision: 1 }, ...initial };
  const calls = [], states = [], timers = new Map(), events = new Map();
  let app, timerId = 0, closed = 0;
  class FixtureApp {
    constructor() { app = this; }
    host = { displayMode: mode, theme: 'dark' };
    getHostContext() { return this.host; }
    async connect() { if (!delayed) this.ontoolresult({ structuredContent: structuredClone(current) }); }
    async callServerTool(request) {
      calls.push(request);
      return request.name === 'get_chat_task_plan'
        ? { structuredContent: structuredClone(current) } : { structuredContent: { acknowledged: true } };
    }
    async requestTeardown() { closed++; }
    async sendSizeChanged(size) { calls.push({ name: 'size', size }); }
    async close() {}
  }
  const window = { parent: {}, addEventListener: (name, fn) => events.set(name, fn), dispatchEvent() {} };
  const document = { hidden: false, documentElement: { dataset: {} }, addEventListener: (name, fn) => events.set(name, fn) };
  const context = vm.createContext({ window, document, FixtureApp, crypto: { randomUUID }, Event,
    AbortController, queueMicrotask, requestAnimationFrame: fn => fn(),
    setTimeout: fn => { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id) });
  const bridge = source.replace('__TASK_PLAN_ARCHIVE__', String(archive));
  await vm.runInContext(`(async () => { ${bridge}\n})()`, context);
  await flush();
  window.taskPlanPanel.onState(value => {
    states.push(structuredClone(value));
    window.taskPlanPanel.rendered({ plan_id: value.plan?.id, revision: value.plan?.revision, counter: 'fixture' });
  });
  await flush();
  return {
    calls, states, timers, app, events, document,
    opening: structuredClone(current),
    get closed() { return closed; },
    setPlan(plan) { current = { ...current, plan, storeVersion: { ...current.storeVersion, revision: current.storeVersion.revision + 1 } }; },
    async tick() {
      const pending = [...timers.values()]; timers.clear();
      await Promise.all(pending.map(fn => fn())); await flush();
    },
  };
}
for (const mode of ['inline', 'fullscreen']) {
  const late = await mount(mode, true);
  await late.app.onhostcontextchanged();
  await late.tick();
  assert.ok(!late.calls.some(c => c.name === 'get_chat_task_plan'), 'No claim before opening result');
  late.setPlan({ ...late.opening.plan, status: 'completed', revision: 2 });
  late.app.ontoolresult({ structuredContent: late.opening });
  await flush();
  assert.equal(late.calls.find(c => c.name === 'get_chat_task_plan').arguments.plan_id, late.opening.plan.id);
  assert.equal(late.states.at(-1).plan.status, 'completed');

  const view = await mount(mode);
  const original = view.states.at(-1);
  view.app.onerror(new Error('Offline'));
  assert.equal(view.document.documentElement.dataset.panelSync, 'retrying');
  assert.deepEqual(view.states.at(-1), original, 'Keep the last plan while disconnected');
  await view.tick();
  assert.equal(view.document.documentElement.dataset.panelSync, 'connected');
  assert.equal(view.calls.find(c => c.name === 'get_chat_task_plan').arguments.plan_id, original.plan.id);
  view.app.ontoolresult({ structuredContent: { ...original, plan: { ...original.plan, id: randomUUID(), status: 'completed' } } });
  assert.equal(view.states.at(-1).plan.id, original.plan.id);
  view.document.hidden = true;
  view.events.get('visibilitychange')();
  assert.ok(view.timers.size > 0, 'An offscreen active view still receives completion');
  assert.equal(view.states.at(-1).plan.status, 'active');
  assert.equal(view.closed, 0, 'An active tab stays open');
  const completed = { ...view.states.at(-1).plan, status: 'completed', revision: 2, finished: 2, total: 2 };
  view.setPlan(completed);
  await view.tick();
  assert.equal(view.calls.filter(c => c.name === 'get_chat_task_plan').at(-1).arguments.plan_id, original.plan.id);
  assert.equal(view.states.at(-1).plan.status, 'completed');
  assert.equal(view.closed, 0, 'Completion does not close the tab');
  assert.equal(view.timers.size, 0, 'Completed views no longer poll live storage');
  assert.ok(view.calls.some(c => c.name === 'release_task_plan_panel'), 'Completed views release their live lease');
  assert.ok(view.calls.some(c => c.name === 'ack_task_plan_panel' && c.arguments.revision === 2));
  const reads = view.calls.filter(c => c.name === 'get_chat_task_plan').length;
  view.setPlan(null);
  await view.app.onhostcontextchanged(); await view.events.get('visibilitychange')(); await flush();
  view.app.ontoolresult({ structuredContent: { panel: true, thread_id: randomUUID(), plan: null } });
  assert.equal(view.states.at(-1).plan.status, 'completed', 'Cleanup cannot erase the mounted final snapshot');
  assert.equal(view.calls.filter(c => c.name === 'get_chat_task_plan').length, reads);
  assert.equal(view.closed, 0);
}
for (const mode of ['inline', 'fullscreen']) {
  const view = await mount(mode);
  view.setPlan(null); await view.tick();
  if (mode === 'inline') {
    assert.equal(view.states.at(-1).retired, true, 'Cancellation still collapses the live inline card');
    assert.ok(view.calls.some(c => c.name === 'size' && c.size.height === 1));
  } else assert.equal(view.closed, 1, 'Cancellation still closes an active tab');
}
const explicit = await mount('inline', false, { explicit_view: true });
assert.ok(explicit.calls.some(call => call.name === 'get_chat_task_plan'), 'An explicit card refreshes its plan');
const explicitRead = explicit.calls.find(call => call.name === 'get_chat_task_plan');
assert.equal(explicitRead.arguments.plan_id, explicit.opening.plan.id);
assert.ok(!Object.hasOwn(explicitRead.arguments, 'instance_id'), 'The explicit card does not claim a panel lease');
explicit.setPlan({ ...explicit.opening.plan, revision: 2 });
await explicit.tick();
assert.equal(explicit.states.at(-1).plan.revision, 2, 'An explicit card shows updates');
await explicit.app.onteardown();
assert.ok(!explicit.calls.some(call => call.name === 'ack_task_plan_panel' || call.name === 'release_task_plan_panel'));

for (const state of [{}, { thread_id: null, message: 'Не удалось определить текущий чат' }]) {
  const empty = await mount('inline', false, { explicit_view: true, plan: null, ...state });
  assert.equal(empty.states.at(-1).plan, null);
  assert.notEqual(empty.states.at(-1).retired, true);
  assert.ok(!empty.calls.some(call => call.name === 'get_chat_task_plan'), 'An empty explicit card does not claim another plan later');
  const snapshot = empty.states.at(-1);
  empty.app.onerror(new Error('Transport disconnected'));
  assert.deepEqual(empty.states.at(-1), snapshot, 'A frozen empty card keeps its original message');
}
const archive = await mount('inline', false, {
  plan: { id: randomUUID(), status: 'completed', revision: 1, steps: [] },
}, true);
for (const view of [await mount('inline', false, { explicit_view: true }), archive, await mount('inline')]) {
  const { dataset } = view.document.documentElement;
  assert.equal(dataset.theme, 'dark');
  assert.equal(dataset.displayMode, 'inline');
  view.app.host = { theme: 'light', displayMode: 'fullscreen' };
  view.app.onhostcontextchanged(view.app.host);
  await flush();
  assert.equal(dataset.theme, 'light');
  assert.equal(dataset.displayMode, 'fullscreen');
  view.app.host = { theme: 'auto', displayMode: 'unknown' };
  view.app.onhostcontextchanged(view.app.host);
  await flush();
  assert.ok(!Object.hasOwn(dataset, 'theme'));
  assert.ok(!Object.hasOwn(dataset, 'displayMode'));
}
assert.deepEqual(archive.calls.map(call => call.name), ['ack_completed_task_plan']);
console.log('Bridge lifecycle: explicit cards update without leases; completed inline and tab snapshots persist; cancellation still retires live views.');
