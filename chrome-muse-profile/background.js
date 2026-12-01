const MUSE_ORIGIN = 'https://muse.ai';
const WATCHDOG_ALARM = 'muse-profile-watchdog';
const RELOAD_COOLDOWN_MS = 25000;
const STALE_CONTENT_POLL_MS = 25000;
const HARD_RELOAD_STALE_MS = 45000;
const storageReady = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
let watchdogBusy = false;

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
  if (!response.ok) throw new Error(data.error || 'Gateway Browser lỗi.');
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
  try {
    chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
  } catch {}
}

async function watchdogTick() {
  if (watchdogBusy) return;
  watchdogBusy = true;
  try {
    await storageReady;
    const { link } = await chrome.storage.local.get('link');
    if (!link) return;
    const session = await chrome.storage.session.get(['museTabId', 'lastContentPollAt', 'bgTabId']);
    const tab = await findMuseTab(session.museTabId);
    if (!tab) {
      const created = await chrome.tabs.create({ url: MUSE_ORIGIN + '/', active: true }).catch(() => null);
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
      let bgTabId = session.bgTabId;
      if (!bgTabId) {
        bgTabId = crypto.randomUUID();
        await chrome.storage.session.set({ bgTabId });
      }
      const pollRes = await gateway(link.port, '/extension/poll', {
        tab: bgTabId,
        ready: false,
        protocol: 2,
        mainChat: true,
        stage: 'Watchdog đánh thức tab Muse',
      }, link.token).catch(() => null);
      await wakeTab(tab.id);
      if (pollRes?.recover === 'wake_reload' || staleMs > HARD_RELOAD_STALE_MS) {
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
  const session = await chrome.storage.session.get(['museTabId', 'lastContentPollAt']);
  let museTabId = session.museTabId;
  if (link && sender.tab && sender.frameId === 0 && sender.url?.startsWith(MUSE_ORIGIN + '/')) {
    const tracked = Number.isInteger(museTabId)
      ? await chrome.tabs.get(museTabId).catch(() => null)
      : null;
    const trackedStale = tracked && message.type === 'poll' && message.ready === true
      && sender.tab.id !== tracked.id
      && Date.now() - (session.lastContentPollAt || 0) > 30000;
    if (!tracked?.url?.startsWith(MUSE_ORIGIN + '/') || tracked.discarded || trackedStale) {
      museTabId = sender.tab.id;
      await chrome.storage.session.set({ museTabId });
      await preventDiscard(museTabId);
    }
  }
  if (!link || !sender.tab || sender.frameId !== 0 || sender.tab.id !== museTabId
      || !sender.url?.startsWith(MUSE_ORIGIN + '/')) {
    return { enabled: false };
  }
  if (message.type === 'poll') {
    await chrome.storage.session.set({ lastContentPollAt: Date.now() });
    await preventDiscard(sender.tab.id);
    const result = await gateway(link.port, '/extension/poll', {
      tab: message.tab, ready: message.ready === true,
      protocol: message.protocol, needsApproval: message.needsApproval === true,
      mainChat: message.mainChat === true,
      ...(typeof message.stage === 'string' ? { stage: message.stage } : {}),
    }, link.token);
    if (result?.command) {
      await wakeTab(sender.tab.id);
    } else if (result?.recover === 'wake_reload') {
      await wakeTab(sender.tab.id);
      if (message.ready !== true) {
        await reloadTabWithCooldown(sender.tab.id);
      }
    }
    return { enabled: true, ...result };
  }
  if (message.type === 'media-chunk' || message.type === 'video-chunk') {
    return gateway(link.port, '/extension/' + message.type, message.chunk, link.token);
  }
  if (message.type === 'result') {
    return gateway(link.port, '/extension/result', message.result, link.token);
  }
  throw new Error('Thao tác tab Muse không hợp lệ.');
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm?.name === WATCHDOG_ALARM) {
    void watchdogTick();
  }
});

chrome.runtime.onStartup.addListener(() => {
  ensureWatchdogAlarm();
  void watchdogTick();
});

chrome.runtime.onInstalled.addListener(async () => {
  ensureWatchdogAlarm();
  await storageReady;
  const { link } = await chrome.storage.local.get('link');
  if (!link) return;
  const tabs = await chrome.tabs.query({ url: MUSE_ORIGIN + '/*' }).catch(() => []);
  const target = tabs.find(tab => tab.active) || tabs[0];
  if (target?.id) {
    await chrome.storage.session.set({ museTabId: target.id });
    await wakeTab(target.id);
    await chrome.tabs.reload(target.id).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(data => respond({ ok: true, data }))
    .catch(error => respond({ ok: false, error: error.message }));
  return true;
});

ensureWatchdogAlarm();
