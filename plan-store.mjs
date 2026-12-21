import { planThreadId } from './chat-panel.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// Outside the versioned plugin cache. Each MCP process shares this database.
export function openPlanStore({ busyTimeout = 10_000 } = {}) {
  const path = process.env.TASK_PLAN_DB ?? join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'task-plan', 'plans.sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=${busyTimeout};`);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > 1) throw new Error(`Unsupported task plan storage version: ${version}`);
  db.exec('CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, data TEXT NOT NULL); PRAGMA user_version=1;');
  db.exec('CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT OR IGNORE INTO store_meta(key,value) VALUES(?,?)').run('generation', randomUUID());
  db.prepare('INSERT OR IGNORE INTO store_meta(key,value) VALUES(?,?)').run('revision', '0');
  const generation = db.prepare('SELECT value FROM store_meta WHERE key=?').get('generation').value;
  const upsert = db.prepare('INSERT INTO plans(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
  // Retire only an empty legacy outbox. Leave any undelivered data recoverable.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_outbox'").get()
        && !db.prepare('SELECT 1 FROM companion_outbox LIMIT 1').get()) {
      db.exec('DROP TABLE companion_outbox');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  let queue = Promise.resolve();
  db.exec('CREATE TABLE IF NOT EXISTS panel_receipts (thread_id TEXT NOT NULL, instance_id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(thread_id, instance_id))');
  db.exec('CREATE TABLE IF NOT EXISTS panel_presence (thread_id TEXT PRIMARY KEY, instance_id TEXT, seen_at INTEGER NOT NULL DEFAULT 0, opening_until INTEGER NOT NULL DEFAULT 0)');
  db.exec(`CREATE TABLE IF NOT EXISTS subagent_runs (
    thread_id TEXT NOT NULL, agent_id TEXT NOT NULL, turn_id TEXT,
    stopped INTEGER NOT NULL DEFAULT 0, plan_id TEXT, step_id TEXT, expires_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id, agent_id)
  ); CREATE INDEX IF NOT EXISTS subagent_runs_plan ON subagent_runs(plan_id)`);
  db.exec(`CREATE TABLE IF NOT EXISTS named_runs (
    thread_id TEXT NOT NULL, task_name TEXT NOT NULL, agent_id TEXT,
    phase TEXT NOT NULL DEFAULT 'idle', turn_id TEXT,
    plan_id TEXT, step_id TEXT, expires_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id, task_name)
  ); CREATE INDEX IF NOT EXISTS named_runs_plan ON named_runs(plan_id);
  CREATE TABLE IF NOT EXISTS agent_calls (
    thread_id TEXT NOT NULL, call_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id, call_id)
  )`);
  const expiresAt = () => Date.now() + 60 * 60 * 1000;
  const pruneSubagentRuns = () => {
    db.prepare('DELETE FROM agent_calls WHERE expires_at <= ?').run(Date.now());
    for (const table of ['subagent_runs', 'named_runs']) {
      db.prepare(`DELETE FROM ${table} WHERE (plan_id IS NULL AND expires_at <= ?)
        OR (plan_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM plans WHERE id=${table}.plan_id))`)
        .run(Date.now());
    }
  };

  // Reconcile inside the plan transaction. Release old owners before binding
  // new ones so moving a worker does not carry a previous completion across.
  function syncAssignments(plans) {
    pruneSubagentRuns();
    const assignments = [];
    for (const plan of plans.values()) {
      if (plan.status !== 'active') continue;
      const thread = planThreadId(plan, plans);
      if (!thread) continue;
      for (const step of plan.steps) {
        if (step.status !== 'in_progress') continue;
        for (const agent of step.agents ?? []) {
          if (agent.task_name || agent.agent_id) assignments.push({
            thread, plan: plan.id, step: step.id, task: agent.task_name, id: agent.agent_id,
          });
        }
      }
    }
    for (const run of db.prepare('SELECT * FROM named_runs WHERE plan_id IS NOT NULL').all()) {
      if (plans.has(run.plan_id) && !assignments.some(a => a.thread === run.thread_id
          && a.plan === run.plan_id && a.step === run.step_id && a.task === run.task_name)) {
        // Keep the worker identity and turn boundary for a later followup_task.
        db.prepare(`UPDATE named_runs SET plan_id=NULL, step_id=NULL, phase='idle', expires_at=?
          WHERE thread_id=? AND task_name=?`).run(expiresAt(), run.thread_id, run.task_name);
      }
    }
    for (const run of db.prepare('SELECT * FROM subagent_runs WHERE plan_id IS NOT NULL').all()) {
      if (plans.has(run.plan_id) && !assignments.some(a => a.thread === run.thread_id
          && a.plan === run.plan_id && a.step === run.step_id && !a.task && a.id === run.agent_id)) {
        db.prepare('DELETE FROM subagent_runs WHERE thread_id=? AND agent_id=?').run(run.thread_id, run.agent_id);
      }
    }
    for (const a of assignments) {
      if (a.task) {
        db.prepare(`INSERT INTO named_runs(thread_id,task_name,plan_id,step_id,expires_at) VALUES(?,?,?,?,0)
          ON CONFLICT(thread_id,task_name) DO UPDATE SET plan_id=excluded.plan_id,step_id=excluded.step_id
          WHERE named_runs.plan_id IS NULL`).run(a.thread, a.task, a.plan, a.step);
      } else {
        db.prepare(`INSERT INTO subagent_runs(thread_id,agent_id,plan_id,step_id,expires_at) VALUES(?,?,?,?,0)
          ON CONFLICT(thread_id,agent_id) DO UPDATE SET plan_id=excluded.plan_id,step_id=excluded.step_id
          WHERE subagent_runs.plan_id IS NULL AND expires_at > ?`).run(a.thread, a.id, a.plan, a.step, Date.now());
      }
    }
  }

  function recordHook(update) {
    db.exec('BEGIN IMMEDIATE');
    try {
      pruneSubagentRuns();
      if (update()) db.exec("UPDATE store_meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'");
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const pruneCompleted = () => {
    const roots = db.prepare(`SELECT id,data FROM plans
      WHERE json_extract(data,'$.parentPlanId') IS NULL
        AND json_extract(data,'$.status') IN ('completed','cancelled')
        AND julianday(json_extract(data,'$.completedAt')) <= julianday('now', '-30 seconds')`).all();
    for (const row of roots) {
      const plan = JSON.parse(row.data);
      const thread = (plan.threadId ?? plan.goalLink?.threadId)?.toLowerCase();
      if (thread) {
        const scope = thread + ':' + row.id;
        db.prepare('DELETE FROM panel_presence WHERE thread_id IN (?,?)').run(scope, scope + ':tab');
        db.prepare('DELETE FROM store_meta WHERE key=?').run('panel_open:' + scope);
        // Keep only the ordering boundary so an older root cannot reappear.
        const key = 'panel_retired_before:' + thread;
        const boundary = { at: plan.createdAt, sequence: plan.createdSequence ?? 0, id: plan.id };
        const prior = db.prepare('SELECT value FROM store_meta WHERE key=?').get(key);
        const previous = prior && JSON.parse(prior.value);
        if (!previous || boundary.at > previous.at || (boundary.at === previous.at
            && (boundary.sequence > previous.sequence || (boundary.sequence === previous.sequence && boundary.id > previous.id)))) {
          db.prepare('INSERT INTO store_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(key, JSON.stringify(boundary));
        }
      }
      db.prepare(`WITH RECURSIVE retired(id) AS (
        SELECT ? UNION SELECT p.id FROM plans p JOIN retired r ON json_extract(p.data,'$.parentPlanId')=r.id
      ) DELETE FROM plans WHERE id IN retired`).run(row.id);
      if (thread) db.prepare(`DELETE FROM panel_receipts WHERE thread_id=? AND EXISTS (
        SELECT 1 FROM json_each(panel_receipts.data,'$.history') h WHERE json_extract(h.value,'$.plan_id')=?
      )`).run(thread, row.id);
    }
    return roots.length > 0;
  };
  setInterval(() => {
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (pruneCompleted()) db.exec("UPDATE store_meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'");
        pruneSubagentRuns();
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } catch (error) { console.error('Task Plan cleanup failed:', error.message); }
  }, 30_000).unref();
  const presence = threadId => {
    const row = db.prepare('SELECT instance_id,seen_at,opening_until FROM panel_presence WHERE thread_id=?').get(threadId);
    const now = Date.now();
    return { active: Boolean(row?.instance_id && now - row.seen_at < 15000),
      opening: Boolean(row?.opening_until > now), instance_id: row?.instance_id ?? null };
  };
  const chatPresence = threadId => {
    const inline = presence(threadId);
    const tab = presence(threadId + ':tab');
    return inline.active || !tab.active ? inline : tab;
  };
  return {
    panelPresence: chatPresence,
    syncAssignments,
    agentStatuses(planId) {
      const legacy = db.prepare('SELECT step_id,agent_id FROM subagent_runs WHERE plan_id=? AND stopped=1').all(planId);
      const named = db.prepare(`SELECT step_id,task_name,phase FROM named_runs
        WHERE plan_id=? AND phase IN ('stopped','early_stop','followup')`).all(planId);
      return legacy.concat(named.map(({ phase, ...run }) =>
        phase === 'followup' ? { ...run, status: 'working' } : run));
    },
    recordAgentTool(threadId, taskName, agentId, tool, callId) {
      recordHook(() => {
        const claim = db.prepare('INSERT OR IGNORE INTO agent_calls VALUES(?,?,?)').run(threadId, callId, expiresAt());
        if (!claim.changes) return false;
        if (tool === 'followup_task') {
          const run = db.prepare(`UPDATE named_runs SET
            phase=CASE WHEN phase='early_stop' THEN 'stopped' ELSE 'followup' END, expires_at=?
            WHERE thread_id=? AND task_name=? AND agent_id=? RETURNING plan_id`)
            .get(expiresAt(), threadId, taskName, agentId);
          return run?.plan_id;
        }
        // Start and even Stop can arrive before PostToolUse for a short job.
        const initial = db.prepare('SELECT turn_id,stopped FROM subagent_runs WHERE thread_id=? AND agent_id=?')
          .get(threadId, agentId);
        const run = db.prepare(`INSERT INTO named_runs(thread_id,task_name,agent_id,phase,turn_id,expires_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(thread_id,task_name) DO UPDATE SET
          agent_id=excluded.agent_id, phase=excluded.phase, turn_id=excluded.turn_id, expires_at=excluded.expires_at
          RETURNING plan_id`).get(threadId, taskName, agentId, initial?.stopped ? 'stopped' : 'spawn',
            initial?.turn_id ?? null, expiresAt());
        return run.plan_id;
      });
    },
    recordSubagentLifecycle(threadId, agentId, turnId, event) {
      recordHook(() => {
        if (event === 'SubagentStart') {
          db.prepare(`INSERT INTO subagent_runs(thread_id,agent_id,turn_id,expires_at) VALUES(?,?,?,?)
            ON CONFLICT(thread_id,agent_id) DO UPDATE SET turn_id=excluded.turn_id
            WHERE subagent_runs.turn_id IS NULL`).run(threadId, agentId, turnId, expiresAt());
          db.prepare(`UPDATE named_runs SET turn_id=? WHERE thread_id=? AND agent_id=? AND turn_id IS NULL`)
            .run(turnId, threadId, agentId);
        } else if (event === 'SubagentStop') {
          const legacy = db.prepare(`UPDATE subagent_runs SET stopped=1
            WHERE thread_id=? AND agent_id=? AND turn_id=? AND stopped=0 RETURNING plan_id`)
            .get(threadId, agentId, turnId);
          // Only the initial child turn gets a Start. Later child UUIDv7s
          // must advance past the previous turn, even on hook redelivery.
          const named = db.prepare(`UPDATE named_runs SET
            phase=CASE WHEN phase='idle' THEN 'idle'
              WHEN phase='stopped' THEN 'early_stop' ELSE 'stopped' END, turn_id=?
            WHERE thread_id=? AND agent_id=? AND ((phase='spawn' AND turn_id=?)
              OR (phase IN ('followup','idle','stopped') AND turn_id < ?)) RETURNING plan_id`)
            .get(turnId, threadId, agentId, turnId, turnId);
          return legacy?.plan_id || named?.plan_id;
        }
      });
    },
    getPanelSettings() {
      const row = db.prepare('SELECT value FROM store_meta WHERE key=?').get('panel_show_agent_icons');
      return { showAgentIcons: row?.value !== 'false' };
    },
    setShowAgentIcons(showAgentIcons) {
      // Called in the same store transaction that orders panel snapshots.
      db.prepare('INSERT INTO store_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('panel_show_agent_icons', String(showAgentIcons));
      db.exec("UPDATE store_meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'");
    },
    claimPanelOpen(threadId) {
      const current = presence(threadId);
      if (current.active || current.opening) return { ...current, should_open: false };
      db.prepare('INSERT INTO panel_presence(thread_id,instance_id,seen_at,opening_until) VALUES(?,NULL,0,?) ON CONFLICT(thread_id) DO UPDATE SET instance_id=NULL,seen_at=0,opening_until=excluded.opening_until')
        .run(threadId, Date.now() + 15000);
      const token = randomUUID();
      db.prepare('INSERT INTO store_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('panel_open:' + threadId, token);
      return { active: false, opening: true, instance_id: null, should_open: true, open_token: token };
    },
    consumePanelOpen(threadId, token) {
      const state = presence(threadId);
      const stored = db.prepare('SELECT value FROM store_meta WHERE key=?').get('panel_open:' + threadId);
      if (state.active || !state.opening || stored?.value !== token) return false;
      db.prepare('DELETE FROM store_meta WHERE key=?').run('panel_open:' + threadId);
      return true;
    },
    touchPanel(threadId, instanceId, tab) {
      const key = tab ? threadId + ":tab" : threadId;
      const current = presence(key);
      if (current.active && current.instance_id !== instanceId) return false;
      db.prepare('INSERT INTO panel_presence(thread_id,instance_id,seen_at,opening_until) VALUES(?,?,?,0) ON CONFLICT(thread_id) DO UPDATE SET instance_id=excluded.instance_id,seen_at=excluded.seen_at,opening_until=0')
        .run(key, instanceId, Date.now());
      db.prepare('DELETE FROM panel_presence WHERE thread_id=? AND instance_id=?')
        .run(tab ? threadId : threadId + ':tab', instanceId);
      if (!tab) db.prepare('DELETE FROM store_meta WHERE key=?').run('panel_open:' + threadId);
      return true;
    },
    releasePanel(threadId, instanceId) {
      db.prepare('DELETE FROM panel_presence WHERE (thread_id=? OR thread_id GLOB ?) AND instance_id=?')
        .run(threadId, threadId + ':*', instanceId);
    },
    nextPlanSequence() {
      const row = db.prepare('SELECT value FROM store_meta WHERE key=?').get('plan_sequence');
      const next = Number(row?.value ?? 0) + 1;
      db.prepare('INSERT INTO store_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('plan_sequence', String(next));
      return next;
    },
    recordPanelReceipt(threadId, value) {
      const previous = db.prepare('SELECT data FROM panel_receipts WHERE thread_id=? AND instance_id=?').get(threadId, value.instance_id);
      const prior = previous ? JSON.parse(previous.data) : null;
      const history = [...(prior?.history ?? []), { plan_id: value.plan_id ?? null, revision: value.revision ?? null, counter: value.counter }].slice(-8);
      const at = new Date().toISOString();
      db.prepare('INSERT INTO panel_receipts(thread_id,instance_id,data,updated_at) VALUES(?,?,?,?) ON CONFLICT(thread_id,instance_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
        .run(threadId, value.instance_id, JSON.stringify({ ...value, thread_id: threadId, history, at }), at);
      db.prepare('DELETE FROM panel_receipts WHERE thread_id=? AND instance_id NOT IN (SELECT instance_id FROM panel_receipts WHERE thread_id=? ORDER BY updated_at DESC LIMIT 20)').run(threadId, threadId);
    },
    panelReceipts(threadId) {
      return db.prepare('SELECT data FROM panel_receipts WHERE thread_id=? ORDER BY updated_at DESC LIMIT 10').all(threadId).map(row => JSON.parse(row.data));
    },
    run(plans, action, { stampSnapshot = false, ...options } = {}) {
      const operation = queue.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const pruned = pruneCompleted();
          plans.clear();
          const before = new Map();
          const rows = Object.hasOwn(options, 'scopeThreadId')
            ? options.scopeThreadId ? db.prepare(`WITH RECURSIVE selected(id,data) AS (
                SELECT id,data FROM (SELECT id,data FROM plans
                  WHERE json_extract(data,'$.parentPlanId') IS NULL
                    AND lower(coalesce(json_extract(data,'$.threadId'),json_extract(data,'$.goalLink.threadId'))) = ?
                    AND NOT EXISTS (SELECT 1 FROM store_meta m WHERE m.key='panel_retired_before:' || ?
                      AND (json_extract(plans.data,'$.createdAt'), coalesce(json_extract(plans.data,'$.createdSequence'),0), plans.id)
                        <= (json_extract(m.value,'$.at'), json_extract(m.value,'$.sequence'), json_extract(m.value,'$.id')))
                  ORDER BY json_extract(data,'$.createdAt') DESC, coalesce(json_extract(data,'$.createdSequence'),0) DESC, id DESC LIMIT 1)
                UNION SELECT id,data FROM plans WHERE id=? AND json_extract(data,'$.parentPlanId') IS NULL
                  AND lower(coalesce(json_extract(data,'$.threadId'),json_extract(data,'$.goalLink.threadId'))) = ?
                  AND json_extract(data,'$.status') = 'completed'
                UNION SELECT p.id,p.data FROM plans p JOIN selected parent ON json_extract(p.data,'$.parentPlanId') = parent.id
              ) SELECT id,data FROM selected`).all(options.scopeThreadId, options.scopeThreadId, options.finalPlanId ?? null, options.scopeThreadId) : []
            : db.prepare('SELECT id,data FROM plans').all();
          for (const row of rows) {
            const plan = JSON.parse(row.data);
            if (plan.id !== row.id || !Array.isArray(plan.steps)) throw new Error('Invalid task plan storage record');
            plans.set(row.id, plan); before.set(row.id, row.data);
          }
          const result = await action();
          let changed = pruned;
          for (const [id, plan] of plans) {
            const data = JSON.stringify(plan);
            if (before.get(id) !== data) { upsert.run(id, data); changed = true; }
          }
          let revision = Number(db.prepare('SELECT value FROM store_meta WHERE key=?').get('revision').value);
          if (changed) {
            revision += 1;
            db.prepare('UPDATE store_meta SET value=? WHERE key=?').run(String(revision), 'revision');
          }
          if (stampSnapshot) result.structuredContent.storeVersion = { generation, revision };
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK'); plans.clear(); throw error;
        }
      });
      queue = operation.catch(() => {});
      return operation;
    },
  };
}
