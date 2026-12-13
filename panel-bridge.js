const panelArchive = __TASK_PLAN_ARCHIVE__;
const panelListeners = new Set();
const panelInstanceId = crypto.randomUUID();
const panelRetiredGenerations = new Set();
let panelApp;
let panelLatest;
let panelLatestSignature = '';
let panelExpectedThread = null;
let panelIdentityViolation = false;
let panelVersion = null;
let panelLastAcceptedRead = 0;
let panelReadSequence = 0;
let panelReadInFlight = null;
let panelReadAbort = null;
let panelRefreshWanted = false;
let panelConnected = false;
let panelDisposed = false;
let panelTimer = null;
let panelPendingAck = null;
let panelAckInFlight = false;
let panelReleaseInFlight = null;
let panelHasShownPlan = false;
let panelCloseRequested = false;
let panelArchiveAck = null;
let panelFrozen = false;
let panelTabEmoji = '';
let panelTabIcon;
const panelIsInline = () => panelApp?.getHostContext()?.displayMode === 'inline';
// A mounted active view must receive completion even while it is offscreen.
const panelCanRefresh = () => !document.hidden || panelLatest?.plan?.status === 'active';

document.documentElement.dataset.panelInstance = panelInstanceId;
const panelUUID = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const panelStableValue = value => {
  if (Array.isArray(value)) return value.map(panelStableValue);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, panelStableValue(value[key])]),
  );
  return value;
};
const panelUpdateTabLabel = () => {
  const plan = !panelArchive && panelApp?.getHostContext()?.displayMode === 'fullscreen' ? panelLatest?.plan : null;
  const title = typeof plan?.title === 'string' ? plan.title.trim() : '';
  if (document.title !== title) document.title = title;

  const emoji = typeof plan?.emoji === 'string' ? plan.emoji : '';
  if (emoji === panelTabEmoji) return;
  panelTabEmoji = emoji;
  panelTabIcon?.remove();
  panelTabIcon = null;
  if (!emoji) return;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.font = '52px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(emoji, 32, 32, 62);
    const icon = document.createElement('link');
    icon.rel = 'icon';
    icon.type = 'image/png';
    icon.setAttribute('sizes', '64x64');
    icon.href = canvas.toDataURL();
    document.head.append(icon);
    panelTabIcon = icon;
  } catch { /* The host can keep its default icon when the preview cannot be generated. */ }
};
const panelPublish = value => {
  if (panelDisposed) return;
  const signature = JSON.stringify(panelStableValue({
    thread_id: value.thread_id,
    plan: value.plan,
    showAgentIcons: value.settings?.showAgentIcons !== false,
    message: value.message ?? '', retired: value.retired === true,
  }));
  panelLatest = value;
  if (signature === panelLatestSignature) return;
  panelLatestSignature = signature;
  panelUpdateTabLabel();
  for (const listener of panelListeners) listener(value);
};
const panelClear = (message, thread = null) => panelPublish({
  panel: true, thread_id: thread, plan: null, message,
});
const panelUnavailable = () => {
  document.documentElement.dataset.panelSync = 'retrying';
  // A transient transport error does not change the bound chat. Preserve its
  // last rendered plan and animations; unknown/changed identity still clears it.
  if (!panelLatest?.plan) panelClear('План временно недоступен', panelExpectedThread);
};
const panelRequestClose = async () => {
  if (panelCloseRequested || panelDisposed) return;
  panelCloseRequested = true;
  try {
    if (typeof window.openai?.requestClose === 'function') {
      await window.openai.requestClose();
      return;
    }
  } catch { /* Fall back to the standard MCP Apps teardown request. */ }
  try { await panelApp.requestTeardown(); } catch { /* The host owns the tab. */ }
};
const panelAccept = (envelope, source, sequence = 0) => {
  if (panelDisposed || panelFrozen || !envelope || envelope.panel !== true) return;
  if (panelIdentityViolation) return;
  // Cached opening-tool notifications may predate this mounted panel. Bind
  // and paint from a fresh read that carries the current host chat metadata.
  if (source === 'notification' && panelLastAcceptedRead === 0) return;
  const thread = panelUUID(envelope.thread_id) ? envelope.thread_id.toLowerCase() : null;
  if (!thread) {
    panelClear(typeof envelope.message === 'string' ? envelope.message : 'Не удалось определить текущий чат');
    return;
  }
  if (panelExpectedThread && thread !== panelExpectedThread) {
    panelIdentityViolation = true;
    clearTimeout(panelTimer);
    panelClear('Открой панель заново в этом чате');
    return;
  }
  panelExpectedThread ??= thread;
  if (envelope.panel_duplicate === true) {
    panelIdentityViolation = true;
    clearTimeout(panelTimer);
    panelClear('План этого чата уже открыт', thread);
    void panelRequestClose();
    return;
  }
  const version = envelope.storeVersion;
  if (!version || typeof version.generation !== 'string' || !version.generation
      || !Number.isSafeInteger(version.revision) || version.revision < 0) {
    panelClear('Не удалось обновить план', thread);
    return;
  }
  if (panelVersion) {
    if (version.generation === panelVersion.generation) {
      if (version.revision < panelVersion.revision) return;
    } else {
      // Notifications can arrive after a newer read, including after a DB
      // reset. Only the latest read can establish a new generation.
      if (source !== 'read' || sequence < panelLastAcceptedRead
          || panelRetiredGenerations.has(version.generation)) return;
      panelRetiredGenerations.add(panelVersion.generation);
    }
  }
  if (source === 'read') panelLastAcceptedRead = Math.max(panelLastAcceptedRead, sequence);
  if (panelLatest?.storeVersion?.generation === version.generation
      && panelLatest.plan?.id === envelope.plan?.id
      && envelope.plan && envelope.plan.revision < panelLatest.plan.revision) return;
  panelVersion = { generation: version.generation, revision: version.revision };
  if (envelope.plan !== null && (!envelope.plan || !panelUUID(envelope.plan.id)
      || !Number.isSafeInteger(envelope.plan.revision) || envelope.plan.revision < 0
      || !Array.isArray(envelope.plan.steps))) {
    panelClear('Не удалось обновить план', thread);
    return;
  }
  if (source === 'read' && !panelIsInline() && panelLatest?.plan
      && panelLatest.plan.id !== envelope.plan?.id) {
    void panelRequestClose();
    return;
  }
  if (source === 'read' && !envelope.plan && panelIsInline()) {
    panelPublish({ ...envelope, thread_id: thread, retired: true });
    // A zero-height document can leave the host at its previous iframe height.
    // Report a positive collapsed size explicitly, after the retired DOM paints.
    requestAnimationFrame(() => {
      void panelApp.sendSizeChanged({ height: 1 }).catch(() => {});
    });
    void panelRelease();
    panelDispose();
    return;
  }
  panelPublish({ ...envelope, thread_id: thread });
  if (envelope.plan) panelHasShownPlan = true;
  if (envelope.plan?.status === 'completed') {
    // The mounted view owns its final snapshot. Cleanup and subsequent plans
    // must not replace it or close its tab; a remount may legitimately be empty.
    panelFrozen = true;
    clearTimeout(panelTimer);
    panelRefreshWanted = false;
    void panelRelease();
  }
  // Only a fresh, valid read can confirm that a previously displayed plan
  // expired or was cancelled. Errors and an initially empty panel stay open.
  else if (source === 'read' && !envelope.plan && panelHasShownPlan && !panelIsInline()) void panelRequestClose();
};
const panelSchedule = () => {
  clearTimeout(panelTimer);
  if (!panelDisposed && !panelFrozen && !panelIdentityViolation && panelConnected && panelCanRefresh()) {
    panelTimer = setTimeout(panelRefresh, document.hidden ? 5000 : 1000);
  }
};
const panelRefresh = () => {
  clearTimeout(panelTimer);
  if (panelDisposed || panelFrozen || panelIdentityViolation || !panelConnected || !panelCanRefresh()) return Promise.resolve();
  if (panelReadInFlight) {
    panelRefreshWanted = true;
    return panelReadInFlight;
  }
  const sequence = ++panelReadSequence;
  const snapshotAtStart = panelLatest;
  panelReadAbort = new AbortController();
  panelReadInFlight = Promise.resolve().then(async () => {
    try {
      const result = await panelApp.callServerTool({ name: 'get_chat_task_plan', arguments: { instance_id: panelInstanceId, tab: !panelIsInline() } },
        { signal: panelReadAbort.signal, timeout: 8000 });
      if (panelDisposed) return;
      if (result.isError || result.structuredContent?.panel !== true) {
        if (panelLatest === snapshotAtStart) panelUnavailable();
        return;
      }
      panelAccept(result.structuredContent, 'read', sequence);
      document.documentElement.dataset.panelSync = 'connected';
    } catch {
      if (!panelDisposed) {
        document.documentElement.dataset.panelSync = 'retrying';
        if (panelLatest === snapshotAtStart) panelUnavailable();
      }
    } finally {
      panelReadInFlight = null;
      panelReadAbort = null;
      const wanted = panelRefreshWanted;
      panelRefreshWanted = false;
      if (wanted && !panelDisposed && !panelFrozen && !panelIdentityViolation && panelCanRefresh()) {
        queueMicrotask(panelRefresh);
      } else panelSchedule();
    }
  });
  return panelReadInFlight;
};
const panelDrainAck = async () => {
  if (panelAckInFlight || !panelConnected || panelDisposed) return;
  panelAckInFlight = true;
  try {
    while (panelPendingAck && !panelDisposed) {
      const acknowledgement = panelPendingAck;
      panelPendingAck = null;
      try {
        await panelApp.callServerTool({ name: 'ack_task_plan_panel', arguments: acknowledgement },
          { timeout: 8000 });
      } catch { /* A missing render receipt must not affect the read-only view. */ }
    }
  } finally { panelAckInFlight = false; }
};
const panelDispose = (close = false) => {
  if (panelDisposed) return;
  panelDisposed = true;
  clearTimeout(panelTimer);
  panelReadAbort?.abort();
  panelPendingAck = null;
  panelListeners.clear();
  if (close) {
    try { Promise.resolve(panelApp?.close?.()).catch(() => {}); } catch {}
  }
};
const panelRelease = () => {
  if (!panelConnected) return Promise.resolve();
  panelReleaseInFlight ??= panelApp.callServerTool({ name: 'release_task_plan_panel', arguments: { instance_id: panelInstanceId } },
    { timeout: 1500 }).catch(() => {});
  return panelReleaseInFlight;
};

window.taskPlanPanel = {
  onState(listener) {
    panelListeners.add(listener);
    if (panelLatest) listener(panelLatest);
    return () => panelListeners.delete(listener);
  },
  rendered(value) {
    if (panelDisposed || !panelLatest) return;
    const plan = panelLatest.plan;
    if (plan && (value.plan_id !== plan.id || value.revision !== plan.revision)) return;
    if (!plan && (value.plan_id != null || value.revision != null)) return;
    if (panelArchive) {
      if (plan) panelArchiveAck ??= panelApp.callServerTool({
        name: 'ack_completed_task_plan', arguments: { plan_id: plan.id },
      }, { timeout: 8000 }).then(result => {
        if (result.isError) panelArchiveAck = null;
      }).catch(() => { panelArchiveAck = null; });
      return;
    }
    const acknowledgement = { instance_id: panelInstanceId, counter: String(value.counter ?? '').slice(0, 40) };
    if (plan) {
      acknowledgement.plan_id = plan.id;
      acknowledgement.revision = plan.revision;
    }
    panelPendingAck = acknowledgement;
    void panelDrainAck();
  },
};
window.addEventListener('pagehide', () => {
  const release = panelRelease();
  panelDispose();
  void release.finally(() => { try { Promise.resolve(panelApp?.close?.()).catch(() => {}); } catch {} });
}, { once: true });
document.addEventListener('visibilitychange', () => {
  clearTimeout(panelTimer);
  if (!document.hidden) void panelRefresh();
  else panelSchedule();
});

try {
  if (window.parent === window) {
    panelClear('Открой панель из чата Codex');
  } else {
    panelApp = new __PANEL_APP_CLASS__({ name: 'Task Plan', version: '0.2.2' }, {}, { autoResize: true });
    // Register all host notifications before the initialization handshake.
    panelApp.ontoolresult = result => {
      const envelope = result.structuredContent;
      if (!panelArchive) panelAccept(envelope, 'notification');
      else if (envelope?.panel === true && panelUUID(envelope.thread_id) && envelope.plan?.status === 'completed') {
        panelPublish(envelope);
      }
    };
    panelApp.onhostcontextchanged = () => {
      panelUpdateTabLabel();
      if (!panelArchive) void panelRefresh();
    };
    panelApp.onteardown = async () => { panelDispose(); await panelRelease(); return {}; };
    panelApp.onerror = () => {
      if (panelConnected && !panelDisposed) panelUnavailable();
    };
    await panelApp.connect();
    if (!panelDisposed) {
      panelConnected = !panelArchive;
      document.documentElement.dataset.panelEnvironment = 'mcp-app';
      void panelDrainAck();
      void panelRefresh();
    }
  }
} catch {
  panelClear('Не удалось подключить панель');
}
window.dispatchEvent(new Event('task-plan-panel-ready'));
