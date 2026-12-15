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
let selecting;
let observedTabs;
let lastTabCheck = 0;
let wakingWindow = false;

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
  // Normal polling never brings the window forward. Only an explicit open or
  // the bounded recovery of a stalled worker can do that.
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

// A window hidden behind another profile can keep sending extension polls
// while Muse itself waits for a real window focus event. Activating an already
// active tab doesn't generate one. Only attempt this on a dedicated window.
async function wakeStalledWindow(tabId) {
  if (wakingWindow) return false;
  wakingWindow = true;
  try {
    const session = await chrome.storage.session.get([
      'museTabId','protectedTabId','leasedTabId','unreadySince','lastWindowWakeAt','trackedAvailability',
    ]);
    const now = Date.now();
    if (session.museTabId !== tabId || session.protectedTabId || session.leasedTabId
        || session.trackedAvailability !== 'composer_missing' || !session.unreadySince
        || now - session.unreadySince < 10000 || now - (session.lastWindowWakeAt || 0) < 180000) return false;
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || tab.audible || tab.discarded || tab.pendingUrl || tab.status !== 'complete'
        || !tab.url?.startsWith(MUSE_ORIGIN + '/')) return false;
    const win = await chrome.windows.get(tab.windowId);
    if (win.focused || win.type !== 'normal' || !['normal','maximized'].includes(win.state)) return false;
    const previous = await chrome.windows.getLastFocused().catch(() => null);
    await chrome.storage.session.set({lastWindowWakeAt:now});
    await chrome.windows.update(win.id,{focused:true});
    await new Promise(resolve => setTimeout(resolve,450));
    // Never pull the user back after they have moved to another window/tab.
    if ((await chrome.windows.get(win.id)).focused && (await chrome.tabs.get(tabId)).active) {
      if (previous?.focused && previous.id !== win.id) {
        await chrome.windows.update(previous.id,{focused:true})
          .catch(() => chrome.windows.update(win.id,{focused:false}));
      } else await chrome.windows.update(win.id,{focused:false});
    }
    return true;
  } catch { return false; }
  finally { wakingWindow = false; }
}

async function reloadTabWithCooldown(tabId, navigate = false) {
  if (!Number.isInteger(tabId)) return false;
  const { lastReloadAt = 0 } = await chrome.storage.session.get('lastReloadAt');
  if (Date.now() - lastReloadAt < RELOAD_COOLDOWN_MS) return false;
  await chrome.storage.session.set({ lastReloadAt: Date.now() });
  await wakeTab(tabId);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url?.startsWith(MUSE_ORIGIN + '/')) return false;
  if (navigate) {
    // Revisit the original route in the same tab. Keep any saved thread ID.
    await chrome.tabs.update(tabId, { url: tab.url }).catch(() => {});
  } else await chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => {});
  return true;
}

// Runs only on the Muse origin, including tabs left by older extension
// versions. Return a boolean only, never any text from the page.
function idleDuplicate() {
  if (location.href !== 'https://muse.ai/' || document.readyState !== 'complete'
      || document.hasFocus() || document.visibilityState !== 'hidden') return false;
  if (document.querySelector('[data-testid="hatch-composer-stop-button"],[data-hatch-composer-approval-stack],'
      + '[data-testid^="hatch-composer-attachment-"],input[type="password"],[role="dialog"],dialog[open]')) return false;
  for (const field of document.querySelectorAll('input:not([type="hidden"]),textarea,[contenteditable="true"],[role="textbox"]')) {
    if (field.files?.length || (field.value ?? field.textContent ?? '').trim()) return false;
  }
  return true;
}

async function museTabs() {
  const tabs = await chrome.tabs.query({url: MUSE_ORIGIN + '/*'});
  observedTabs = tabs.length;
  lastTabCheck = Date.now();
  return tabs;
}

function disposable(tab, state) {
  return tab?.url === MUSE_ORIGIN + '/' && tab.status === 'complete'
    && !tab.active && !tab.pinned && !tab.audible && !tab.pendingUrl && !tab.discarded
    && tab.id !== state.museTabId && tab.id !== state.leasedTabId && tab.id !== state.protectedTabId;
}

async function pruneDuplicates(target, tabs) {
  if (tabs.length < 2 || !chrome.scripting?.executeScript) return;
  for (const tab of tabs) {
    if (tab.id === target.id) continue;
    try {
      const keys = ['museTabId','leasedTabId','protectedTabId'];
      const before = await chrome.storage.session.get(keys);
      if (before.museTabId !== target.id || !disposable(tab,before)) continue;
      const [result] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:idleDuplicate});
      if (result?.result !== true) continue;
      const [keep, candidate, state] = await Promise.all([
        chrome.tabs.get(target.id), chrome.tabs.get(tab.id), chrome.storage.session.get(keys),
      ]);
      if (state.museTabId !== target.id || !keep?.url?.startsWith(MUSE_ORIGIN + '/')
          || !disposable(candidate,state)) continue;
      await chrome.tabs.remove(candidate.id);
    } catch { /* A closed, inaccessible or navigating tab is never a reason to close another one. */ }
  }
  await museTabs();
}

async function chooseMuseTab() {
  const session = await chrome.storage.session.get(['museTabId','leasedTabId','protectedTabId']);
  // A failed query is not evidence that no Muse tab exists.
  const tabs = await museTabs();
  let target = tabs.find(t => t.id === session.leasedTabId)
    || tabs.find(t => t.id === session.protectedTabId)
    || tabs.find(t => t.id === session.museTabId)
    || tabs.find(t => t.active && !t.discarded) || tabs.find(t => !t.discarded) || tabs[0];
  if (!target) {
    const pending = (await chrome.tabs.query({})).find(t => t.pendingUrl?.startsWith(MUSE_ORIGIN + '/')
      || t.url?.startsWith(MUSE_ORIGIN + '/'));
    target = pending || await chrome.tabs.create({ url: MUSE_ORIGIN + '/', active: true });
    await chrome.storage.session.set({lastContentPollAt:Date.now()});
    observedTabs = 1;
  }
  if (target?.id) {
    await chrome.storage.session.set({ museTabId: target.id });
    await preventDiscard(target.id);
    await pruneDuplicates(target,tabs);
  }
  return target;
}

function singleMuseTab() {
  if (!selecting) selecting = chooseMuseTab().finally(() => { selecting = null; });
  return selecting;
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
    const tab = await singleMuseTab();
    if (!tab || tab.status === 'loading') return;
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

// Only the explicit per-profile repair may move an old worker window that
// was hidden by the legacy Windows launcher. Keep the live document intact.
async function revealMuseTab(tabId, restore) {
  if (restore) {
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    const source = windows.find(w => w.tabs?.length === 1 && w.tabs[0].id === tabId);
    const destination = windows.find(w => w.id !== source?.id);
    const tab = source?.tabs[0];
    if (windows.length === 2 && destination && tab?.url?.startsWith(MUSE_ORIGIN + '/')
        && !tab.pinned && !tab.audible && !tab.pendingUrl && !tab.discarded
        && (tab.groupId ?? -1) === -1 && source.incognito === destination.incognito) {
      await chrome.tabs.move(tabId, { windowId: destination.id, index: -1 }).catch(() => {});
    }
  }
  await wakeTab(tabId, { focusWindow: true });
}

async function openMuse() {
  const tab = await singleMuseTab();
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
    if (Date.now() - lastTabCheck > 10000 && chrome.tabs.query) {
      await museTabs().catch(() => { observedTabs = undefined; });
    }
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
      museTabs: observedTabs,
      ...(message.turnEvidence === 'reply' ? { turnEvidence: 'reply' } : {}),
      ...(typeof message.activeId === 'string' ? { activeId: message.activeId } : {}),
      ...(typeof message.activeThread === 'string' ? { activeThread: message.activeThread } : {}),
      ...(typeof message.availability === 'string' ? { availability: message.availability } : {}),
      ...(typeof message.stage === 'string' ? { stage: message.stage } : {}),
    }, link.token);
    const stalled = message.availability === 'composer_missing' && message.safeToWake === true
      && !message.activeId && !message.ready && !message.needsApproval && !message.blocked;
    if (result?.command) {
      await chrome.storage.session.set({ leasedTabId: sender.tab.id });
      await wakeTab(sender.tab.id);
    } else if (result?.openMuse && !message.activeId && !message.needsApproval
        && (!message.blocked || message.availability === 'draft') && !session.leasedTabId) {
      await revealMuseTab(sender.tab.id, result.openMuse === 'restore');
    } else if (stalled && await wakeStalledWindow(sender.tab.id)) {
      // Let the page hydrate. Do not undo the wake with an immediate reload.
      await chrome.storage.session.set({lastReloadAt:Date.now()});
    } else if (result?.recover === 'wake_reload') {
      if (!message.needsApproval && !message.blocked) {
        if (result.releaseLease && session.leasedTabId === sender.tab.id) await chrome.storage.session.remove('leasedTabId');
        await reloadTabWithCooldown(sender.tab.id, message.availability === 'composer_missing');
      }
    } else if (((message.canUpdate === true && message.ready === true) || stalled) && !message.activeId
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

// Opening a profile while another Chrome process is running need not start
// the browser again. Do not wait for the next alarm on a blank new window.
chrome.windows?.onCreated?.addListener(win => {
  if (win.type === 'normal' && !win.incognito) void watchdogTick().catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  ensureWatchdogAlarm();
  await storageReady;
  const { link, localUpdate } = await chrome.storage.local.get(['link', 'localUpdate']);
  if (!link) return;
  if (localUpdate?.tabId) await chrome.storage.session.set({museTabId:localUpdate.tabId});
  const target = await singleMuseTab();
  if (target?.id) {
    await chrome.storage.session.set({ museTabId: target.id });
    await wakeTab(target.id);
    if (target.status !== 'loading' && target.url?.startsWith(MUSE_ORIGIN + '/')) {
      await chrome.scripting.executeScript({target:{tabId:target.id},files:['muse.js']}).catch(() => {});
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(data => respond({ ok: true, data }))
    .catch(error => respond({ ok: false, error: error.message, status: error.status }));
  return true;
});

ensureWatchdogAlarm();
