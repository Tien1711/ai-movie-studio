const MUSE_ORIGIN = 'https://muse.ai';
const WATCHDOG_ALARM = 'muse-profile-watchdog';
const RELOAD_COOLDOWN_MS = 25000;
const STALE_CONTENT_POLL_MS = 25000;
const HARD_RELOAD_STALE_MS = 45000;
const UNREADY_TAB_HANDOFF_MS = 5000;
const UPDATE_CHECK_MS = 30000;
const UPDATE_RETRY_MS = 5 * 60000;
const storageReady = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
let watchdogBusy = false;
let lastUpdateCheck = 0;

function isNewerVersion(candidate, installed) {
  const version = /^\d{1,5}(?:\.\d{1,5}){0,3}$/;
  if (typeof candidate !== 'string' || typeof installed !== 'string'
      || !version.test(candidate) || !version.test(installed)) return false;
  const parts = candidate.split('.').map(Number);
  const current = installed.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const difference = (parts[i] || 0) - (current[i] || 0);
    if (difference) return difference > 0;
  }
  return false;
}

async function reloadLocalUpdate(link, tabId) {
  const now = Date.now();
  if (now - lastUpdateCheck < UPDATE_CHECK_MS) return;
  lastUpdateCheck = now;
  // Read only the manifest in this installed extension's own folder.
  const response = await fetch(chrome.runtime.getURL('manifest.json'), {
    cache: 'no-store', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return;
  const { version } = await response.json();
  if (!isNewerVersion(version, chrome.runtime.getManifest().version)) return;
  const { localUpdate } = await chrome.storage.local.get('localUpdate');
  if (localUpdate?.version === version && now - localUpdate.at < UPDATE_RETRY_MS) return;

  const state = await gateway(link.port, '/extension/poll', { watchdog: true }, link.token);
  if (state.hold || state.recover) return;
  const session = await chrome.storage.session.get(['museTabId', 'leasedTabId', 'protectedTabId']);
  if (session.museTabId !== tabId || session.leasedTabId || session.protectedTabId) return;
  await chrome.storage.local.set({ localUpdate: { version, at: now, tabId } });
  chrome.runtime.reload();
}

async function gateway(port, path, body, token) {
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    redirect: 'error',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Gateway Browser lỗi.');
    error.status = response.status;
    throw error;
  }
  return data;
}

async function preventDiscard(tabId) {
  if (!Number.isInteger(tabId)) return;
  await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
}

async function wakeTab(tabId, { focusWindow = false } = {}) {
  if (!Number.isInteger(tabId)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url?.startsWith(MUSE_ORIGIN + '/')) return;
  // Luôn kích hoạt tab Muse bên trong cửa sổ của chính nó & khóa chống ngủ đông,
  // KHÔNG tự bật cửa sổ lên đè màn hình làm việc của người dùng trừ khi user chủ động bấm Mở tab Muse.
  await chrome.tabs.update(tab.id, { active: true, autoDiscardable: false }).catch(() => {});
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (win) {
    if (win.state === 'minimized') {
      await chrome.windows.update(win.id, { state: 'normal', focused: focusWindow }).catch(() => {});
    } else if (focusWindow) {
      await chrome.windows.update(win.id, { focused: true }).catch(() => {});
    }
  }
}

async function reloadTabWithCooldown(tabId) {
  if (!Number.isInteger(tabId)) return false;
  const { lastReloadAt = 0 } = await chrome.storage.session.get('lastReloadAt');
  if (Date.now() - lastReloadAt < RELOAD_COOLDOWN_MS) return false;
  await chrome.storage.session.set({ lastReloadAt: Date.now() });
  await wakeTab(tabId);
  await chrome.tabs.reload(tabId).catch(() => {});
  return true;
}

async function findMuseTab(museTabId) {
  if (Number.isInteger(museTabId)) {
    const tracked = await chrome.tabs.get(museTabId).catch(() => null);
    if (tracked?.url?.startsWith(MUSE_ORIGIN + '/')) return tracked;
  }
  const tabs = await chrome.tabs.query({ url: MUSE_ORIGIN + '/*' }).catch(() => []);
  const target = tabs.find(tab => tab.active && !tab.discarded) || tabs.find(tab => !tab.discarded) || tabs[0] || null;
  if (target?.id) {
    await chrome.storage.session.set({ museTabId: target.id });
    await preventDiscard(target.id);
  }
  return target;
}

function ensureWatchdogAlarm() {
  void chrome.alarms.get(WATCHDOG_ALARM).then(alarm => {
    if (!alarm) return chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
  }).catch(() => {});
}

async function watchdogTick() {
  if (watchdogBusy) return;
  watchdogBusy = true;
  try {
    await storageReady;
    const { link } = await chrome.storage.local.get('link');
    if (!link) return;
    const session = await chrome.storage.session.get(['museTabId', 'lastContentPollAt', 'protectedTabId']);
    const tab = await findMuseTab(session.museTabId);
    if (!tab) {
      const created = await chrome.tabs.create({ url: MUSE_ORIGIN + '/', active: false }).catch(() => null);
      if (created?.id) {
        await chrome.storage.session.set({ museTabId: created.id, lastContentPollAt: Date.now() });
        await wakeTab(created.id);
      }
      return;
    }
    await preventDiscard(tab.id);
    if (tab.discarded) {
      await reloadTabWithCooldown(tab.id);
      return;
    }
    const staleMs = session.lastContentPollAt ? (Date.now() - session.lastContentPollAt) : (STALE_CONTENT_POLL_MS + 1);
    if (staleMs > STALE_CONTENT_POLL_MS) {
      const pollRes = await gateway(link.port, '/extension/poll', {
        watchdog: true,
      }, link.token).catch(() => null);
      await wakeTab(tab.id);
      const current = await chrome.storage.session.get(['museTabId', 'lastContentPollAt', 'protectedTabId']);
      if (current.museTabId === tab.id && current.protectedTabId !== tab.id
          && current.lastContentPollAt === session.lastContentPollAt
          && (pollRes?.recover === 'wake_reload' || (staleMs > HARD_RELOAD_STALE_MS && !pollRes?.hold))) {
        await reloadTabWithCooldown(tab.id);
      }
    }
  } finally {
    watchdogBusy = false;
  }
}

async function openMuse() {
  const { museTabId } = await chrome.storage.session.get('museTabId');
  if (Number.isInteger(museTabId)) {
    const tab = await chrome.tabs.get(museTabId).catch(() => null);
    if (tab?.url?.startsWith(MUSE_ORIGIN + '/')) {
      await wakeTab(tab.id, { focusWindow: true });
      return;
    }
  }
  const tab = await chrome.tabs.create({ url: MUSE_ORIGIN + '/', active: false });
  await chrome.storage.session.set({ museTabId: tab.id });
  await wakeTab(tab.id, { focusWindow: true });
}

async function handle(message, sender) {
  await storageReady;
  const { link } = await chrome.storage.local.get('link');
  if (sender.url === chrome.runtime.getURL('popup.html')) {
    if (message.type === 'status') return { paired: !!link, name: link?.name };
    if (message.type === 'open' && link) return openMuse();
    if (message.type === 'pair') {
      const { port, code, name } = message;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Cổng gateway không hợp lệ.');
      const { token } = await gateway(port, '/extension/pair', { code, name });
      await chrome.storage.local.set({ link: { port, token, name } });
      ensureWatchdogAlarm();
      return;
    }
    throw new Error('Thao tác extension không hợp lệ.');
  }
  if (message.type === 'wake') {
    await wakeTab(sender.tab?.id);
    return { woke: true };
  }
  if (message.type === 'sleep') {
    const ms = Math.min(5000, Math.max(0, Number(message.ms) || 0));
    await new Promise(resolve => setTimeout(resolve, ms));
    return { slept: ms };
  }
  const session = await chrome.storage.session.get([
    'museTabId', 'lastContentPollAt', 'unreadySince', 'protectedTabId', 'leasedTabId', 'trackedAvailability',
  ]);
  let museTabId = session.museTabId;
  if (link && sender.tab && sender.frameId === 0 && sender.url?.startsWith(MUSE_ORIGIN + '/')) {
    const tracked = Number.isInteger(museTabId)
      ? await chrome.tabs.get(museTabId).catch(() => null)
      : null;
    const now = Date.now();
    const lastPollAge = now - (session.lastContentPollAt || 0);
    const leased = tracked && session.leasedTabId === tracked.id;
    const trackedStale = tracked && message.type === 'poll' && message.ready === true
      && sender.tab.id !== tracked.id
      && (session.protectedTabId !== tracked.id || session.trackedAvailability === 'login_required')
      && (leased ? lastPollAge > 60000 : lastPollAge > 30000
        || session.unreadySince && now - session.unreadySince >= UNREADY_TAB_HANDOFF_MS);
    if (!tracked?.url?.startsWith(MUSE_ORIGIN + '/') || tracked.discarded || trackedStale) {
      museTabId = sender.tab.id;
      await chrome.storage.session.set({ museTabId, unreadySince: null, leasedTabId: null });
      await preventDiscard(museTabId);
    }
  }
  if (!link || !sender.tab || sender.frameId !== 0 || sender.tab.id !== museTabId
      || !sender.url?.startsWith(MUSE_ORIGIN + '/')) {
    return { enabled: false };
  }
  if (message.type === 'poll') {
    await chrome.storage.session.set({
      lastContentPollAt: Date.now(),
      protectedTabId: message.blocked || message.needsApproval ? sender.tab.id : null,
      trackedAvailability: message.availability || null,
      unreadySince: message.ready ? null : museTabId === session.museTabId
        ? (session.unreadySince || Date.now()) : Date.now(),
    });
    await preventDiscard(sender.tab.id);
    const result = await gateway(link.port, '/extension/poll', {
      tab: message.tab, ready: message.ready === true,
      protocol: message.protocol, needsApproval: message.needsApproval === true,
      mainChat: message.mainChat === true,
      blocked: message.blocked === true,
      resumeCapable: message.resumeCapable === true,
      refreshBeforeSend: message.refreshBeforeSend === true && message.canUpdate === true
        && !message.activeId && !message.blocked && !message.needsApproval,
      extensionVersion: chrome.runtime.getManifest?.().version,
      ...(message.turnEvidence === 'reply' ? { turnEvidence: 'reply' } : {}),
      ...(typeof message.activeId === 'string' ? { activeId: message.activeId } : {}),
      ...(typeof message.activeThread === 'string' ? { activeThread: message.activeThread } : {}),
      ...(typeof message.availability === 'string' ? { availability: message.availability } : {}),
      ...(typeof message.stage === 'string' ? { stage: message.stage } : {}),
    }, link.token);
    if (result?.command) {
      await chrome.storage.session.set({ leasedTabId: sender.tab.id });
      await wakeTab(sender.tab.id);
    } else if (result?.recover === 'wake_reload') {
      await reloadTabWithCooldown(sender.tab.id);
    } else if (message.canUpdate === true && message.ready === true && !message.activeId
        && !message.blocked && !message.needsApproval && !session.leasedTabId && !result?.hold) {
      await reloadLocalUpdate(link, sender.tab.id).catch(() => {});
    }
    return { enabled: true, ...result };
  }
  if (message.type === 'media-chunk' || message.type === 'video-chunk') {
    return gateway(link.port, '/extension/' + message.type, message.chunk, link.token);
  }
  if (message.type === 'begin') {
    return gateway(link.port, '/extension/begin', message.job, link.token);
  }
  if (message.type === 'result') {
    let result;
    try {
      result = await gateway(link.port, '/extension/result', message.result, link.token);
    } finally {
      if (session.leasedTabId === sender.tab.id) {
        await chrome.storage.session.remove('leasedTabId');
      }
    }
    if (message.result.recoverTab && !message.result.needsApproval && !result.recoveryScheduled) {
      await reloadTabWithCooldown(sender.tab.id);
    }
    return result;
  }
  throw new Error('Thao tác tab Muse không hợp lệ.');
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm?.name === WATCHDOG_ALARM) {
    void watchdogTick().catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const { museTabId } = await chrome.storage.session.get('museTabId');
  if (tabId === museTabId) void watchdogTick().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureWatchdogAlarm();
  void watchdogTick().catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  ensureWatchdogAlarm();
  await storageReady;
  const { link, localUpdate } = await chrome.storage.local.get(['link', 'localUpdate']);
  if (!link) return;
  const tabs = await chrome.tabs.query({ url: MUSE_ORIGIN + '/*' }).catch(() => []);
  const target = tabs.find(tab => tab.id === localUpdate?.tabId) || tabs.find(tab => tab.active) || tabs[0];
  if (target?.id) {
    await chrome.storage.session.set({ museTabId: target.id });
    await wakeTab(target.id);
    await chrome.tabs.reload(target.id).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(data => respond({ ok: true, data }))
    .catch(error => respond({ ok: false, error: error.message, status: error.status }));
  return true;
});

ensureWatchdogAlarm();
