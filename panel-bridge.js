const panelArchive = __TASK_PLAN_ARCHIVE__;
const panelListeners = new Set();
const panelInstanceId = crypto.randomUUID();
const panelRetiredGenerations = new Set();
let panelApp;
let panelLatest;
let panelLatestSignature = '';
let panelExpectedThread = null;
let panelPlanId = null;
let panelIdentityViolation = false;
let panelVersion = null;
let panelOpeningReceived = false;
let panelExplicitView = false;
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
const panelUpdateHostContext = () => {
  if (panelDisposed) return;
  const { theme, displayMode } = panelApp.getHostContext() ?? {};
  const { dataset } = document.documentElement;
  if (theme === 'light' || theme === 'dark') dataset.theme = theme;
  else delete dataset.theme;
  if (['inline', 'fullscreen', 'pip'].includes(displayMode)) dataset.displayMode = displayMode;
  else delete dataset.displayMode;
  panelUpdateTabLabel();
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
const panelAccept = envelope => {
  if (panelDisposed || panelFrozen || !envelope || envelope.panel !== true) return;
  if (panelIdentityViolation) return;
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
  if (panelPlanId && envelope.plan && envelope.plan.id !== panelPlanId) return;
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
      if (panelRetiredGenerations.has(version.generation)) return;
      panelRetiredGenerations.add(panelVersion.generation);
    }
  }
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
  if (!envelope.plan && !panelExplicitView && !panelIsInline() && (panelHasShownPlan || panelPlanId)) {
    void panelRequestClose();
    return;
  }
  if (!envelope.plan && !panelExplicitView && panelIsInline()) {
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
  if (envelope.plan) {
    panelPlanId = envelope.plan.id;
    panelHasShownPlan = true;
  }
  panelPublish({ ...envelope, thread_id: thread });
  if (envelope.plan?.status === 'completed' || (panelExplicitView && !envelope.plan)) {
    // The mounted view keeps its final snapshot after cleanup.
    // An empty explicit card also stays empty when a new plan is created.
    panelFrozen = true;
    clearTimeout(panelTimer);
    panelRefreshWanted = false;
    void panelRelease();
  }
};
const panelSchedule = () => {
  clearTimeout(panelTimer);
  if (!panelDisposed && !panelFrozen && !panelIdentityViolation && panelConnected && panelCanRefresh()) {
    panelTimer = setTimeout(panelRefresh, document.hidden ? 5000 : 1000);
  }
};
const panelRefresh = () => {
  clearTimeout(panelTimer);
  if (!panelOpeningReceived || panelDisposed || panelFrozen || panelIdentityViolation || !panelConnected || !panelCanRefresh()) return Promise.resolve();
  if (panelReadInFlight) {
    panelRefreshWanted = true;
    return panelReadInFlight;
  }
  const snapshotAtStart = panelLatest;
  panelReadAbort = new AbortController();
  panelReadInFlight = Promise.resolve().then(async () => {
    try {
      const result = await panelApp.callServerTool({ name: 'get_chat_task_plan', arguments: {
        ...(panelExplicitView ? {} : { instance_id: panelInstanceId, tab: !panelIsInline() }),
        ...(panelPlanId ? { plan_id: panelPlanId } : {}),
      } },
        { signal: panelReadAbort.signal, timeout: 8000 });
      if (panelDisposed) return;
      if (result.isError || result.structuredContent?.panel !== true) {
        if (panelLatest === snapshotAtStart) panelUnavailable();
        return;
      }
      panelAccept(result.structuredContent);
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
  if (!panelConnected || panelExplicitView) return Promise.resolve();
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
    if (panelDisposed || panelExplicitView || !panelLatest) return;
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
    panelApp = new __PANEL_APP_CLASS__({ name: 'Task Plan', version: '0.5.2' }, {}, { autoResize: true });
    // Register all host notifications before the initialization handshake.
    panelApp.ontoolresult = result => {
      const envelope = result.structuredContent;
      if (!panelArchive) {
        // connect() can finish before the opening result. Never lease the
        // latest plan until this card's own identity is known.
        if (panelOpeningReceived || envelope?.panel !== true) return;
        if (envelope.plan !== null && !panelUUID(envelope.plan?.id)) return;
        panelOpeningReceived = true;
        panelPlanId = envelope.plan?.id ?? null;
        panelExplicitView = envelope.explicit_view === true;
        if (panelExplicitView) {
          // Explicit cards have their own view of the same plan and never claim its panel lease.
          panelExpectedThread = panelUUID(envelope.thread_id) ? envelope.thread_id.toLowerCase() : null;
          panelAccept(envelope);
          if (!panelExpectedThread || !panelPlanId) panelFrozen = true;
        }
        if (panelConnected) void panelRefresh();
      } else if (envelope?.panel === true && panelUUID(envelope.thread_id) && envelope.plan?.status === 'completed') {
        panelPublish(envelope);
      }
    };
    panelApp.onhostcontextchanged = () => {
      panelUpdateHostContext();
      if (!panelArchive) void panelRefresh();
    };
    panelApp.onteardown = async () => { panelDispose(); await panelRelease(); return {}; };
    panelApp.onerror = () => {
      if (panelConnected && !panelDisposed && !panelFrozen && !panelIdentityViolation) panelUnavailable();
    };
    await panelApp.connect();
    if (!panelDisposed) {
      panelConnected = !panelArchive;
      panelUpdateHostContext();
      document.documentElement.dataset.panelEnvironment = 'mcp-app';
      void panelDrainAck();
      void panelRefresh();
    }
  }
} catch {
  panelClear('Не удалось подключить панель');
}
window.dispatchEvent(new Event('task-plan-panel-ready'));
