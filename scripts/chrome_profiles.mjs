import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BrowserMediaFiles } from './browser_media_files.mjs';

const PAIR_TTL_MS = 10 * 60 * 1000;
const ONLINE_TTL_MS = 120 * 1000;
const MAX_PROFILES = 32;
const PROFILE_PROTOCOL = 2;
const AVAILABILITY = new Set(['login_required', 'approval_required', 'busy_page', 'booting', 'composer_missing', 'draft']);
const digest = token => createHash('sha256').update(token).digest('hex');
const THREAD_ORIGIN = 'https://muse.ai';

function museThread(value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.origin === THREAD_ORIGIN && !url.username && !url.password) {
      return url.origin + url.pathname + url.search;
    }
  } catch {}
  return null;
}

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class ChromeProfiles {
  constructor(
    file,
    mediaDir = file ? join(dirname(file), 'browser-media') : undefined,
    {
      onlineTtlMs = ONLINE_TTL_MS,
      notReadyRecoverMs = 20_000,
      recoverCooldownMs = 25_000,
      wakeWindowMs = 45_000,
      staleLeaseMs = 45_000,
      observeMs = 20 * 60_000,
    } = {},
  ) {
    this.file = file;
    this.mediaFiles = new BrowserMediaFiles(mediaDir);
    this.onlineTtlMs = onlineTtlMs;
    this.notReadyRecoverMs = notReadyRecoverMs;
    this.recoverCooldownMs = recoverCooldownMs;
    this.wakeWindowMs = wakeWindowMs;
    this.staleLeaseMs = staleLeaseMs;
    this.observeMs = observeMs;
    this.saved = { selected: null, profiles: [] };
    if (file) {
      try {
        this.saved = JSON.parse(readFileSync(file, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    this.online = new Map();
    this.missingTurnUntil = new Map();
    this.pending = new Map();
    this.receipts = new Map();
    this.pairing = null;
    this.affinity = new Map();
    this.lastUsed = new Map();
    this.notReadySince = new Map();
    this.lastRecoverSent = new Map();
    this.recovering = new Map();
    this.busyRecovery = new Map();
    this.wakeRequestedUntil = 0;
    this.openRequests = new Map();
    this.readyWaiters = new Set();
  }

  // Pool mode: spread requests over every ready paired profile. It turns on by itself
  // once two or more profiles are paired, unless the user pinned the gateway's own window
  // (selected === null) or switched the pool off explicitly.
  get pool() {
    if (this.saved.profiles.length < 2 || this.saved.pool === false) return false;
    return this.saved.pool === true || this.saved.selected !== null;
  }

  selectPool(enabled) {
    if (typeof enabled !== 'boolean') throw new RequestError(422, 'Chế độ chạy song song không hợp lệ.');
    this.save({ ...this.saved, pool: enabled });
    return this.list();
  }

  readyProfiles() {
    return this.saved.profiles.filter(({ id }) => this.readiness(id).ready);
  }

  onlineProfiles() {
    return this.saved.profiles.filter(({ id }) => this.readiness(id).online);
  }

  requestWake() {
    this.wakeRequestedUntil = Date.now() + this.wakeWindowMs;
  }

  _notifyReady() {
    for (const waiter of [...this.readyWaiters]) {
      waiter.check();
    }
  }

  waitForReady(timeoutMs = 20_000, id, waitOffline = false) {
    const ready = () => id ? this.readiness(id).ready : this.readyProfiles().length > 0;
    if (ready()) return Promise.resolve(true);
    if (!waitOffline && (id ? !this.readiness(id).online : this.onlineProfiles().length === 0)) return Promise.resolve(false);
    this.requestWake();
    return new Promise(resolve => {
      let settled = false;
      const done = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.readyWaiters.delete(waiter);
        resolve(result);
      };
      const waiter = {
        check: () => {
          if (ready()) done(true);
        },
        abort: () => done(false),
      };
      const timer = setTimeout(() => done(ready()), timeoutMs);
      this.readyWaiters.add(waiter);
    });
  }

  // Lease one idle ready profile. `affinity` (e.g. a film id) is a soft preference: the same
  // film keeps its browser while that browser is idle, otherwise the least recently used
  // idle profile takes the work so a single film can still fan out across browsers.
  acquire(affinity, taken, estimatedMs = null) {
    const available = this.readyProfiles().filter(({ id }) => !taken.has(id) && !this.pending.has(id));
    // Prefer builds that can collect detached players. Older workers can
    // still take additional jobs when all updated profiles are occupied.
    const current = available.filter(({ id }) => {
      const version = this.online.get(id)?.extensionVersion;
      return version && version.localeCompare('1.5.32', 'en', { numeric: true }) >= 0;
    });
    const free = current.length ? current : available;
    if (!free.length) return null;
    const preferred = affinity ? this.affinity.get(affinity) : undefined;
    // Preserve sticky sessions, sample new workers and bound starvation on slow ones.
    const now = Date.now();
    const rank = ({ id }) => {
      const last = this.lastUsed.get(id) ?? 0;
      if (!estimatedMs?.size) return last;
      if (!last || now - last >= 300000) return last - now;
      return estimatedMs.get(id) ?? 0;
    };
    const chosen = free.find(({ id }) => id === preferred)
      || free.reduce((best, item) => rank(item) < rank(best) ? item : best);
    this.lastUsed.set(chosen.id, Date.now());
    if (affinity) {
      this.affinity.delete(affinity);
      this.affinity.set(affinity, chosen.id);
      if (this.affinity.size > 500) this.affinity.delete(this.affinity.keys().next().value);
    }
    return { id: chosen.id, name: chosen.name, driver: this.profileDriver(chosen.id) };
  }

  save(next) {
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      const temp = this.file + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
        renameSync(temp, this.file);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    this.saved = next;
  }

  get chatMode() {
    return this.saved.chatMode === 'main' ? 'main' : 'side';
  }

  selectChatMode(mode) {
    if (mode !== 'main' && mode !== 'side') throw new RequestError(422, 'Chế độ chat không hợp lệ.');
    this.save({ ...this.saved, chatMode: mode });
    return this.list();
  }

  waitingForComposer(id, now = Date.now()) {
    const job = this.pending.get(id), status = this.online.get(id);
    // Only an unleased job can change documents. A saved thread always
    // resumes as a read-only lookup, including after a gateway restart.
    return !!job && !!(job.refreshTab || job.thread) && !job.leasedTo && !job.needsApproval
      && !job.waitingForLogin && job.deadlineAt > now + 5000
      && !job.writing && !job.mediaSize && status?.missingSince != null
      && now - status.seen < 15000 && now - status.missingSince >= 12000
      && !status.ready && !status.blocked && status.availability === 'composer_missing';
  }

  claimComposerRecovery(id) {
    if (!this.pool || !this.waitingForComposer(id)) return false;
    const job = this.pending.get(id);
    const phase = job.thread ? 'observe' : 'prepare';
    if (job.repairRequested === phase) return false;
    job.repairRequested = phase;
    job.repairRequestedAt = Date.now();
    return true;
  }

  readiness(id) {
    const status = this.online.get(id);
    // An idle tab polls every 0.8–4s. Don't lease a new job to a closed
    // browser while still allowing a running upload its full recovery window.
    const age = status ? Date.now() - status.seen : Infinity;
    const active = this.pending.has(id);
    const online = age < (active ? this.onlineTtlMs : Math.min(this.onlineTtlMs, 45000));
    const fresh = active || age < 15000;
    const reload = online && (status.protocol !== PROFILE_PROTOCOL || (this.chatMode === 'main' && !status.mainChat));
    const recovering = this.recovering.has(id) || this.pending.get(id)?.reconnecting === true;
    const cooldown = (this.missingTurnUntil.get(id) || 0) - Date.now();
    return { online, ready: online && fresh && !reload && !recovering && cooldown <= 0 && status.ready,
      ...(cooldown > 0 ? { retry_after_ms: cooldown } : {}),
      ...(reload ? { reload: true } : {}), ...(recovering ? { recovering: true } : {}) };
  }

  list() {
    return {
      selected: this.saved.selected,
      chat_mode: this.chatMode,
      pool: this.pool,
      profiles: this.saved.profiles.map(({ id, name }) => {
        const job = this.pending.get(id);
        const status = this.readiness(id);
        const availability = status.retry_after_ms ? 'turn_missing' : this.online.get(id)?.availability;
        return {
          id,
          name,
          ...status,
          ...(this.online.get(id)?.extensionVersion ? { extension_version: this.online.get(id).extensionVersion } : {}),
          ...(this.online.get(id)?.recoveryAware ? { recovery_aware: true } : {}),
          ...(status.online && !status.ready && availability ? { availability } : {}),
          ...(Number.isInteger(this.online.get(id)?.museTabs) ? { muse_tabs: this.online.get(id).museTabs } : {}),
          ...(job ? { busy: true, ...(job.stage ? { stage: job.stage } : {}) } : {}),
        };
      }),
    };
  }

  issueCode() {
    const code = randomBytes(16).toString('hex');
    this.pairing = { hash: digest(code), expiresAt: Date.now() + PAIR_TTL_MS };
    return { code, expires_in: PAIR_TTL_MS / 1000 };
  }

  pair({ code, name }, selectFirst = false) {
    if (typeof code !== 'string' || !/^[a-f0-9]{32}$/.test(code)
        || !this.pairing || this.pairing.expiresAt <= Date.now()
        || this.pairing.hash !== digest(code)) {
      throw new RequestError(401, 'Mã ghép nối không đúng hoặc đã hết hạn.');
    }
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) {
      throw new RequestError(422, 'Tên profile phải có từ 1 đến 60 ký tự.');
    }
    if (this.saved.profiles.length >= MAX_PROFILES) {
      throw new RequestError(409, 'Danh sách profile đã đầy. Hãy xóa profile không còn dùng.');
    }
    const id = randomUUID();
    const token = randomBytes(32).toString('hex');
    const autoSelect = selectFirst && this.saved.profiles.length === 0 && !this.saved.selectionExplicit;
    this.save({
      ...this.saved, selected: autoSelect ? id : this.saved.selected,
      profiles: [...this.saved.profiles, { id, name: name.trim(), hash: digest(token) }],
    });
    this.pairing = null;
    return { id, token };
  }

  select(id) {
    if (id !== null && !this.saved.profiles.some(profile => profile.id === id)) {
      throw new RequestError(404, 'Không tìm thấy profile Chrome.');
    }
    this.save({ ...this.saved, selected: id, selectionExplicit: true });
    return this.list();
  }

  remove(id) {
    if (!this.saved.profiles.some(profile => profile.id === id)) {
      throw new RequestError(404, 'Không tìm thấy profile Chrome.');
    }
    this.save({
      ...this.saved,
      selected: this.saved.selected === id ? null : this.saved.selected,
      profiles: this.saved.profiles.filter(profile => profile.id !== id),
    });
    this.online.delete(id);
    this.notReadySince.delete(id);
    this.lastRecoverSent.delete(id);
    this.recovering.delete(id);
    this.busyRecovery.delete(id);
    this.receipts.delete(id);
    const pending = this.pending.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      clearInterval(pending.watchdog);
      this.pending.delete(id);
      this.mediaFiles.discard(pending.command.id);
      pending.complete({ error: 'Profile Chrome đã bị xóa.' });
    }
    return this.list();
  }

  authenticate(header) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(header || '');
    const profile = match && this.saved.profiles.find(item => item.hash === digest(match[1]));
    if (!profile) throw new RequestError(401, 'Profile này chưa được ghép nối.');
    return profile.id;
  }

  recoverySignal(id, now) {
    if (now - (this.lastRecoverSent.get(id) ?? -Infinity) < this.recoverCooldownMs) return {};
    this.lastRecoverSent.set(id, now);
    return { recover: 'wake_reload' };
  }

  requireRecovery(id, tab) {
    this.recovering.set(id, tab);
    this.busyRecovery.set(id, { tab, after: Date.now() + this.notReadyRecoverMs });
    this.lastRecoverSent.delete(id);
    this.requestWake();
  }

  requestOpen(restoreProfile) {
    const targets = this.saved.profiles.filter(p => restoreProfile === undefined || p.id === restoreProfile);
    if (restoreProfile !== undefined && !targets.length) throw new RequestError(404, 'Profile không tồn tại.');
    let scheduled = 0;
    for (const {id} of targets) {
      if (this.pending.has(id)) continue;
      this.openRequests.set(id, { until: Date.now() + 60000, restore: restoreProfile === id });
      scheduled++;
    }
    return scheduled;
  }

  recoverIdleWorker(id) {
    const state = this.online.get(id);
    if (!this.readiness(id).online || this.pending.has(id) || !state?.tab
        || state.availability !== 'busy_page' || !state.blocked) {
      throw new RequestError(409, 'Chỉ khôi phục tab Muse báo bận khi không còn tác vụ Studio.');
    }
    if (!this.recovering.has(id)) this.requireRecovery(id, state.tab);
  }

  poll(id, { tab, ready, protocol, needsApproval, mainChat, stage, watchdog, blocked, availability,
    resumeCapable, activeId, activeThread, turnEvidence, extensionVersion, refreshBeforeSend, museTabs }) {
    const now = Date.now();
    const existing = this.pending.get(id);
    // The background worker reports liveness independently. It never renews or
    // takes over a lease for the document executing the command.
    if (watchdog === true) {
      if (existing?.updateUntil > now && !existing.leasedTo && !this.online.get(id)?.blocked) {
        return { command: null };
      }
      if (existing?.resumable && existing.reconnecting && !existing.needsApproval
          && !existing.waitingForLogin && !existing.writing) {
        // A watchdog reload every 25s can starve the 32s read-only probe.
        // Only extend the grace window while this document still polls.
        const status = this.online.get(id);
        if (existing.repairRequested === 'observe' && !existing.leasedTo
            && status?.availability === 'composer_missing' && now - status.seen < 15000
            && now - existing.repairRequestedAt < 45000) return { command: null, hold: true };
        return { command: null, hold: true, ...this.recoverySignal(id, now) };
      }
      if (existing?.leasedTo || this.online.get(id)?.blocked) return { command: null, hold: true };
      return { command: null, ...(this.recovering.has(id) || this.wakeRequestedUntil > now
        ? this.recoverySignal(id, now) : {}) };
    }
    if (typeof tab !== 'string' || !/^[a-f0-9-]{36}$/.test(tab)) {
      throw new RequestError(422, 'Tab Muse không hợp lệ.');
    }
    const compatible = protocol === PROFILE_PROTOCOL && (this.chatMode !== 'main' || mainChat === true);
    const canResume = existing?.resumable && resumeCapable === true && compatible && !existing.writing
      && (ready === true || (existing.thread && ['busy_page', 'approval_required'].includes(availability)));
    // A restored command has no valid upload lease. Let an old document restart
    // observation from byte zero before it can send another chunk.
    if (existing?.thread && !existing.leasedTo && activeId) {
      return { command: null, ...(needsApproval ? {} : { ...this.recoverySignal(id, now), releaseLease: true }) };
    }
    if (existing?.leasedTo && existing.leasedTo !== tab && !(canResume && existing.reconnecting)) {
      if (existing.resumable && existing.reconnecting && compatible && resumeCapable === true
          && availability === 'login_required') {
        existing.waitingForLogin = true;
        const status = this.online.get(id);
        if (status) Object.assign(status, { ready: false, blocked: true, availability, seen: now });
      }
      return { command: null };
    }
    const isBlocked = blocked === true || (!existing && needsApproval === true);
    const recovery = this.busyRecovery.get(id);
    // A timed-out chat can leave the Stop control visible indefinitely.
    // Allow one refresh of that same document, never a new or leased tab.
    if (recovery && (tab !== recovery.tab || existing || needsApproval || activeId
        || availability !== 'busy_page' || !isBlocked)) this.busyRecovery.delete(id);
    const previous = this.online.get(id);
    const waiting = (existing?.refreshTab || existing?.thread) && !existing.leasedTo;
    const missing = (!existing || waiting) && !isBlocked && !activeId && !needsApproval && compatible
      && ready === false && availability === 'composer_missing';
    const missingSince = missing && previous && now - previous.seen < 45000
      ? previous.missingSince ?? now : now;
    // Keep a live composer in place. A document change or a polling gap
    // invalidates the observation. The worker still checks the editor,
    // connection banner, approvals and drafts immediately before sending.
    const steady = ready === true && !isBlocked && compatible && availability === 'ready'
      && !activeId && !needsApproval && museTabs === 1;
    const steadySince = steady && previous?.tab === tab && now - previous.seen < 15000
      ? previous.steadySince ?? now : now;
    this.online.set(id, { tab, ready: !isBlocked && (ready === true || !!existing?.leasedTo),
      ...(steady ? { steadySince } : {}),
      ...(missing ? { missingSince } : {}),
      ...(Number.isSafeInteger(museTabs) && museTabs >= 0 ? { museTabs } : {}),
      blocked: isBlocked, recoveryAware: typeof blocked === 'boolean',
      availability: AVAILABILITY.has(availability) ? availability : undefined,
      extensionVersion: typeof extensionVersion === 'string' && /^\d+(\.\d+){1,3}$/.test(extensionVersion) ? extensionVersion : undefined,
      protocol, mainChat: mainChat === true, seen: now });
    // Explicit launch selects the existing document, even with an unsent
    // draft. It must never be interpreted as permission to refresh or send.
    const open = this.openRequests.get(id);
    if (open && (open.until <= now || existing)) this.openRequests.delete(id);
    else if (open && !activeId && !needsApproval && compatible
        && (!isBlocked || availability === 'draft') && typeof extensionVersion === 'string'
        && /^\d+(\.\d+){1,3}$/.test(extensionVersion)
        && extensionVersion.localeCompare('1.5.40', 'en', { numeric: true }) >= 0) {
      this.openRequests.delete(id);
      return { command: null, openMuse: open.restore ? 'restore' : 'activate' };
    }
    if (this.busyRecovery.has(id) && now >= recovery.after) {
      const signal = this.recoverySignal(id, now);
      if (signal.recover) this.busyRecovery.delete(id);
      return { command: null, ...signal };
    }
    if (existing?.leasedTo === tab) {
      existing.needsApproval = needsApproval === true;
      if (typeof stage === 'string' && stage.trim()) existing.stage = stage.trim().slice(0, 140);
      if (existing.resumable && activeId === existing.command.id) {
        existing.activeAt = now;
        const thread = museThread(activeThread);
        if (existing.thread && activeThread) existing.missingScans = 0;
        if (existing.thread && turnEvidence === 'reply' && !existing.replySeen) {
          existing.note?.('replyAt');
          existing.replySeen = true;
        }
        if (existing.thread && thread && thread !== existing.thread) {
          existing.checkpoint?.(thread, existing.deadlineAt);
          existing.thread = thread;
        }
        // A restored attachment can mount a permanent zero-size preview.
        // Permit one fresh read of the same turn after sustained evidence,
        // never during generation, approval or an upload.
        const poster = existing.readOnlyLease && existing.command.kind === 'video'
          && thread && thread === existing.thread && turnEvidence === 'reply'
          && !existing.writing && !existing.mediaSize && !existing.needsApproval
          && ready === true && !isBlocked && !existing.posterRetried
          && typeof stage === 'string' && stage.startsWith('Đang kiểm tra kết quả video (thẻ=video, nguồn=0,')
          && stage.includes('wrap=wrapper/ready/poster') && stage.endsWith('/0/0/NaN)');
        if (!poster || existing.posterStage !== stage) {
          existing.posterStage = poster ? stage : null;
          existing.posterSince = now;
        } else if (now - existing.posterSince >= 60000 && now + 60000 < existing.deadlineAt) {
          const signal = this.recoverySignal(id, now);
          if (signal.recover) {
            existing.posterRetried = true;
            existing.leasedTo = null;
            existing.reconnecting = true;
            existing.repairRequested = null;
            existing.command.prompt = '';
            existing.stage = 'Đang mở lại thẻ video chưa tải được dữ liệu';
            return { command: null, hold: true, releaseLease: true, ...signal };
          }
        }
        existing.reconnecting = false;
        existing.waitingForLogin = false;
        this.lastRecoverSent.delete(id);
        return { command: null };
      }
    }
    // Older extensions cannot act on a reload signal when reporting ready.
    // An empty stage from their idle loop also confirms the old command has exited.
    const idleLegacy = typeof blocked !== 'boolean' && typeof stage === 'string' && !stage.trim();
    if (this.recovering.has(id) && (this.recovering.get(id) !== tab || idleLegacy) && ready === true && !isBlocked
        && protocol === PROFILE_PROTOCOL && (this.chatMode !== 'main' || mainChat === true)) {
      this.recovering.delete(id);
    }
    const isReady = this.readiness(id).ready;
    // A completed marker scan in a populated history can also be resumed
    // without an editor. Never treat an empty chat as evidence of a send.
    const canScan = existing?.missingScans > 0 && existing.missingScans <= 2
      && existing.missingScans !== existing.probedScan && !existing.replySeen
      && existing.command.chatMode === 'main' && existing.historyLoaded
      && typeof extensionVersion === 'string' && /^1\.5\.\d+$/.test(extensionVersion)
      && Number(extensionVersion.split('.')[2]) >= 39;
    const readWithoutInput = missing && existing?.repairRequested === 'observe'
      && existing.resumable && resumeCapable === true && ((existing.replySeen && !existing.readProbed) || canScan)
      && existing.command.kind === 'video' && !existing.writing
      && !existing.mediaSize && !existing.needsApproval && !existing.waitingForLogin
      && now - missingSince >= 32000 && existing.deadlineAt > now + 35000;
    if (existing?.thread && !existing.leasedTo && (canResume || readWithoutInput) && !activeId) {
      if (readWithoutInput) {
        if (canScan) existing.probedScan = existing.missingScans;
        else existing.readProbed = true;
        existing.command.prompt = '';
      }
      // Give old builds an idle poll between observation attempts, so their
      // built-in local update check can run even with a long batch waiting.
      const legacyVideo = existing.command.kind === 'video' && /^1\.5\.2[0-9]$/.test(extensionVersion);
      if (legacyVideo && existing.yieldForUpdate && ready && !isBlocked) {
        existing.updateUntil ??= now + 6000;
        if (now < existing.updateUntil) return { command: null };
      }
      // Recollecting a missing local file reuses its original marker. A prior
      // successful upload receipt must not swallow the new upload's result.
      if (this.receipts.get(id)?.command === existing.command.id) this.receipts.delete(id);
      existing.leasedTo = tab;
      existing.resumable = true;
      existing.reconnecting = false;
      const command = this.resumableCommand(existing, now);
      if (legacyVideo && !existing.yieldForUpdate && command.timeoutMs > 90000) {
        existing.yieldForUpdate = true;
        command.timeoutMs = 45000;
      }
      return { command };
    }
    if (existing?.thread && !existing.leasedTo) {
      existing.waitingForLogin = availability === 'login_required';
      return { command: null };
    }
    if (ready === true && isReady) {
      this.notReadySince.delete(id);
      this._notifyReady();
    }
    if (!existing?.leasedTo && !isReady && !isBlocked) {
      if (this.missingTurnUntil.get(id) > now) return { command: null };
      if (!this.notReadySince.has(id)) this.notReadySince.set(id, now);
      const staleDuration = now - this.notReadySince.get(id);
      // Give a slow idle page time to hydrate. Repeated reloads at a fixed
      // interval can keep it on the splash screen indefinitely.
      if (!existing && missing && !this.recovering.has(id) && this.lastRecoverSent.has(id)) {
        const backoff = Math.min(180000, this.recoverCooldownMs * (staleDuration >= 90000 ? 6 : 3));
        if (now - this.lastRecoverSent.get(id) < backoff) return { command: null };
      }
      if (this.recovering.has(id) || this.wakeRequestedUntil > now || staleDuration >= this.notReadyRecoverMs) {
        return { command: null, ...this.recoverySignal(id, now) };
      }
      return { command: null };
    }
    if (!existing) return { command: null };
    if (existing.leasedTo) {
      // A second idle poll may race the first response. Do not hand out
      // another send or discard an upload already owned by this document.
      if (!canResume || activeId || (existing.singleDelivery && existing.leasedTo === tab
          && !existing.reconnecting && (!existing.thread || existing.mediaSize))) return { command: null };
      if (existing.mediaSize) {
        this.mediaFiles.discard(existing.command.id);
        existing.mediaSize = 0;
        existing.lastChunk = null;
      }
      existing.leasedTo = tab;
      existing.waitingForLogin = false;
      existing.leasedAt = now;
      existing.activeAt = null;
      existing.reconnecting = false;
      return { command: this.resumableCommand(existing, now) };
    }
    if (!isReady) return { command: null };
    // A live extension heartbeat is not a receipt from Muse. Before leasing a
    // new command, let an idle, unfocused and empty tab renew its session.
    // Keep the original queue entry and deadline. Never reload a running turn.
    if (!existing.thread && refreshBeforeSend === true && availability === 'ready'
        && (existing.refreshTab || !steady || now - steadySince < 20000)
        && !activeId && !needsApproval && !isBlocked && resumeCapable === true
        && (!existing.refreshTab || existing.refreshTab === tab)) {
      existing.refreshTab = tab;
      existing.stage = 'Đang kết nối lại tab Muse trước khi gửi';
      return { command: null, hold: true, ...this.recoverySignal(id, now) };
    }
    if (existing.refreshTab === tab) return { command: null, hold: true };
    existing.leasedTo = tab;
    existing.leasedAt = now;
    existing.singleDelivery = typeof extensionVersion === 'string'
      && extensionVersion.localeCompare('1.5.32', 'en', { numeric: true }) >= 0;
    existing.resumable = resumeCapable === true;
    return { command: existing.resumable ? this.resumableCommand(existing, now) : existing.command };
  }

  resumableCommand(job, now) {
    const { command, thread, deadlineAt } = job;
    job.readOnlyLease = !!thread;
    const { files, ...details } = command;
    return { ...details, resumeSupported: true, resumeChat: !command.kind, timeoutMs: Math.max(0, Math.min(command.timeoutMs, deadlineAt - now)),
      ...(command.kind === 'video' ? { lookupMs: job.finalLookup ? 45000 : 30000 } : {}),
      ...(thread ? { resumeThread: thread } : { files }) };
  }

  begin(id, data) {
    const job = this.leasedJob(id, data);
    const thread = museThread(data.thread);
    if (!job.resumable || !thread) {
      throw new RequestError(422, 'Cuộc trò chuyện Muse không hợp lệ.');
    }
    if (job.thread && (job.thread !== thread || job.begunBy !== data.tab)) {
      throw new RequestError(409, 'Yêu cầu đã được đánh dấu gửi. Hãy tiếp tục theo dõi lượt chat.');
    }
    if (!job.thread) {
      const deadline = job.command.kind ? Math.max(job.deadlineAt, Date.now() + this.observeMs) : job.deadlineAt;
      job.checkpoint?.(thread, deadline);
      job.deadlineAt = deadline;
    }
    job.thread = thread;
    job.begunBy = data.tab;
    return { accepted: true };
  }

  leasedJob(id, data) {
    const job = this.pending.get(id);
    if (!job || !job.leasedTo || job.leasedTo !== data.tab || job.command.id !== data.id) {
      throw new RequestError(404, 'Yêu cầu Muse đã kết thúc hoặc không thuộc tab này.');
    }
    return job;
  }

  async appendMedia(id, data) {
    const job = this.leasedJob(id, data);
    const previous = job.lastChunk;
    if (previous?.offset === data.offset && previous.data === data.data) return { size: job.mediaSize };
    if (!job.command.kind || data.offset !== job.mediaSize || job.writing) {
      throw new RequestError(409, 'Dữ liệu media gửi sai thứ tự.');
    }
    job.writing = true;
    try {
      job.mediaSize = await this.mediaFiles.append(job.command.id, job.mediaSize, data.data, job.command.kind);
      job.lastChunk = { offset: data.offset, data: data.data };
      if (!data.offset) job.note?.('mediaAt');
    } catch (error) {
      throw new RequestError(422, error.message);
    } finally {
      job.writing = false;
    }
    return { size: job.mediaSize };
  }

  finish(id, data) {
    const receipt = this.receipts.get(id);
    if (receipt?.command === data.id && receipt.tab === data.tab) return receipt.response;
    const pending = this.leasedJob(id, data);
    if (pending.writing) throw new RequestError(409, 'Đang ghi gói media cuối.');
    // Older extensions end a text-only turn after 5s. Resume observation of
    // the original marker, never resubmit its prompt or restart its deadline.
    const awaitingVideo = pending.command.kind === 'video' && !data.error
      && !data.videoUploaded && !data.mediaUploaded && !data.media?.length
      && typeof data.reply === 'string' && !/https:\/\/muse\.ai\/files\//i.test(data.reply)
      && /^(?:đã nhận lệnh|đang (?:dựng|tạo|render|xử lý)|(?:tôi|mình) đang (?:dựng|tạo|render|xử lý)|I['’]m (?:generating|rendering|creating) (?:the|your) video)/iu.test(data.reply.trim());
    const legacyUnconfirmed = data.recoverTab === true && !pending.checkedSend
      && data.error === 'Tab Muse bị mất kết nối ("Không xác nhận là đã gửi").';
    // The marker has disappeared from a loaded history. Re-observe twice,
    // but never click Send again or tie up an idle account for twenty minutes.
    const oldLookupMiss = data.recoverTab === true && data.error?.startsWith?.('Muse chưa xác nhận đã gửi yêu cầu.')
      && /^Tìm mã lượt Muse \([1-9]\d* lượt hiển thị,/.test(pending.stage || '');
    // /thread/new is a draft route, not a durable conversation. Reopening it
    // can produce an empty history forever. Only count completed read-only
    // scans, never an empty main chat, a running response or a login screen.
    const emptyDraft = pending.readOnlyLease && pending.command.chatMode === 'side'
      && /^https:\/\/muse\.ai\/thread\/new\/?(?:\?|$)/.test(pending.thread || '')
      && data.recoverTab === true && (data.emptyDraft === true ||
        (data.emptyDraft === undefined && data.error?.startsWith?.('Muse chưa xác nhận đã gửi yêu cầu.')
          && /^Tìm mã lượt Muse \(0 lượt hiển thị,/.test(pending.stage || '')))
      && !pending.waitingForLogin && !pending.needsApproval;
    if (pending.resumable && pending.thread && (data.markerMissing || oldLookupMiss || emptyDraft) && !pending.replySeen
        && !pending.mediaSize && data.observeAgain && !data.needsApproval) {
      pending.missingScans = (pending.missingScans || 0) + 1;
      pending.historyLoaded = !!(data.markerMissing || oldLookupMiss);
      const version = this.online.get(id)?.extensionVersion;
      const canPage = version && version.localeCompare('1.5.34', 'en', {numeric:true}) >= 0;
      if (pending.missingScans >= 2 && !pending.finalLookup && canPage &&
          pending.command.kind === 'video' && Date.now() + 55000 < pending.deadlineAt) {
        // One final, wider read on the same browser, with no new Send lease.
        pending.finalLookup = true;
        pending.note?.('finalLookupAt');
        pending.command.prompt = '';
      } else if (pending.missingScans >= 2) {
        // A healthy composer heartbeat is insufficient evidence that sends work.
        // Yield to other profiles, without re-submitting an ambiguous request.
        this.missingTurnUntil.set(id, Date.now() + 90_000);
        data = { ...data, observeAgain: false, recoverTab: false, lookupExhausted: true,
          error: 'Không tìm thấy mã lượt gửi sau ' + (pending.finalLookup ? 'ba' : 'hai') +
            ' lần đọc lại lịch sử. Kiểm tra Muse trước khi tạo lại.' };
      }
    }
    if (pending.resumable && pending.thread && (pending.command.kind || data.observeAgain) && !data.needsApproval
        && (data.timedOut || data.observeAgain || awaitingVideo || legacyUnconfirmed) && Date.now() + 5000 < pending.deadlineAt) {
      if (legacyUnconfirmed) pending.checkedSend = true;
      this.mediaFiles.discard(pending.command.id);
      pending.mediaSize = 0;
      pending.lastChunk = null;
      pending.leasedTo = null;
      pending.reconnecting = true;
      pending.stage = pending.finalLookup ? 'Đang dò lịch sử lần cuối, giữ nguyên mã cũ'
          : 'Đang tìm lại kết quả trong lượt Muse đã gửi';
      return { accepted: true };
    }
    clearTimeout(pending.timer);
    clearInterval(pending.watchdog);
    this.pending.delete(id);
    const response = this.finishResult(id, data, pending);
    this.receipts.set(id, { command: data.id, tab: data.tab, response });
    return response;
  }

  async finishResult(id, data, pending) {
    const recoveryScheduled = data.needsApproval !== true && data.recoverTab === true
      && !!(data.error || data.timedOut === true);
    if (data.needsApproval === true) {
      const status = this.online.get(id);
      if (status?.tab === data.tab) Object.assign(status, { ready: false, blocked: true });
    } else if (recoveryScheduled) {
      this.requireRecovery(id, data.tab);
    }
    let mediaUrl;
    let mediaError;
    try {
      if (pending.command.kind && (data.mediaUploaded === true || (pending.command.kind === 'video' && data.videoUploaded === true)) && !data.error) {
        mediaUrl = await this.mediaFiles.finish(pending.command.id, pending.mediaSize, pending.command.kind);
      }
    } catch (error) {
      mediaError = error.message;
    } finally {
      await this.mediaFiles.discardAsync(pending.command.id).catch(() => {});
    }
    const reply = typeof data.reply === 'string' ? data.reply.slice(0, 512000) : '';
    const media = Array.isArray(data.media)
      ? data.media.slice(0, 32).filter(link => typeof link === 'string' && link.length <= 4096) : [];
    pending.complete({
      reply, media, mediaUrl,
      error: mediaError || (typeof data.error === 'string' ? data.error.slice(0, 160) : undefined),
      timedOut: data.timedOut === true,
      needsApproval: data.needsApproval === true,
      retryable: recoveryScheduled && pending.resumable && !pending.thread,
      lookupExhausted: data.lookupExhausted === true && !!pending.thread,
    });
    return { accepted: true, ...(recoveryScheduled ? { recoveryScheduled: true } : {}) };
  }

  close() {
    for (const waiter of [...this.readyWaiters]) {
      waiter.abort();
    }
    this.readyWaiters.clear();
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      clearInterval(job.watchdog);
      this.mediaFiles.discard(job.command.id);
      job.complete({ error: 'Gateway Muse Browser đã dừng.' });
    }
    this.pending.clear();
    this.receipts.clear();
  }

  activeDriver(fallback) {
    const id = this.saved.selected;
    if (!id) return fallback;
    return this.profileDriver(id);
  }

  profileDriver(id) {
    const chatMode = this.chatMode;
    return {
      profileId: id,
      status: async () => {
        const { online, ready, reload } = this.readiness(id);
        return { loggedIn: ready, composerReady: ready, browserRunning: online, reload };
      },
      progress: () => {
        const job = this.pending.get(id);
        if (!job) return null;
        if (job.needsApproval) return 'Muse đang chờ bạn xác nhận trong tab Chrome.';
        if (job.waitingForLogin) return 'Muse cần đăng nhập lại để tiếp tục tác vụ.';
        return job.stage || null;
      },
      run: async (prompt, files, timeoutMs, kind, recovery = {}) => {
        if (!recovery.thread && !this.readiness(id).ready) throw new RequestError(503, 'Mở tab Muse của Studio trong profile Chrome đã chọn.');
        if (this.pending.has(id)) throw new RequestError(409, 'Profile này đang xử lý yêu cầu Muse.');
        const command = {
          id: recovery.commandId || randomUUID(), prompt, timeoutMs, kind, chatMode: recovery.chatMode || chatMode,
          files: files.map(({ buffer, name, mimeType }) => ({ data: buffer.toString('base64'), name, mimeType })),
        };
        const createdAt = Date.now();
        const graceMs = kind ? 65000 : 5000;
        return new Promise(complete => {
          let settled = false;
          const finishOnce = outcome => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(watchdog);
            complete(outcome);
          };
          const expire = () => {
            const job = this.pending.get(id);
            if (job?.command.id !== command.id) return;
            if (Date.now() < job.deadlineAt) {
              timer = setTimeout(expire, job.deadlineAt - Date.now());
              job.timer = timer;
              return;
            }
            clearInterval(watchdog);
            this.pending.delete(id);
            this.mediaFiles.discard(command.id);
            if (!this.online.get(id)?.blocked) {
              this.requireRecovery(id, this.online.get(id)?.tab);
            }
            const status = this.online.get(id);
            if (job?.needsApproval) {
              if (status) Object.assign(status, { ready: false, blocked: true });
              finishOnce({ needsApproval: true });
            } else if (job?.thread) {
              const reason = job.mediaSize ? 'Đã thấy media nhưng tải chưa xong'
                : job.replySeen ? 'Muse đã phản hồi nhưng chưa thu được media'
                  : 'Chưa xác nhận được Muse đã nhận lệnh';
              finishOnce({ error: 'Đã hết hạn theo dõi. ' + reason + '. Kiểm tra lượt cũ trước khi dựng lại.' });
            } else {
              finishOnce({ timedOut: true, retryable: job?.resumable === true });
            }
          };
          const deadlineAt = recovery.deadlineAt || createdAt + timeoutMs + graceMs;
          let timer = setTimeout(expire, Math.max(1, deadlineAt - createdAt));
          const checkEveryMs = Math.min(10_000, Math.max(25, Math.floor(this.staleLeaseMs / 2)));
          const watchdog = setInterval(() => {
            const job = this.pending.get(id);
            if (!job || job.command.id !== command.id) {
              clearInterval(watchdog);
              return;
            }
            const lastSeen = job.leasedTo
              ? (!job.thread && job.resumable ? job.activeAt || job.leasedAt || createdAt : this.online.get(id)?.seen || createdAt)
              : createdAt;
            if (!job.writing && Date.now() - lastSeen > this.staleLeaseMs) {
              if (job.resumable) {
                if (!job.reconnecting) {
                  job.reconnecting = true;
                  job.stage = 'Đang kết nối lại để tiếp tục tác vụ Muse';
                  const status = this.online.get(id);
                  if (status) status.ready = false;
                }
                return;
              }
              this.pending.delete(id);
              this.mediaFiles.discard(command.id);
              const status = this.online.get(id);
              if (job.needsApproval && status) {
                Object.assign(status, { ready: false, blocked: true });
                finishOnce({ needsApproval: true });
              } else {
                this.requireRecovery(id, status?.tab);
                finishOnce({ error: 'Tab Muse bị treo hoặc mất kết nối — đang tự khởi động lại.',
                  retryable: !job.leasedTo });
              }
            }
          }, checkEveryMs);
          this.pending.set(id, {
            command,
            complete: finishOnce,
            timer,
            watchdog,
            leasedTo: null,
            deadlineAt,
            checkpoint: recovery.checkpoint, note: recovery.note, replySeen: !!recovery.replySeen,
            finalLookup: !!recovery.finalLookup, missingScans: recovery.finalLookup ? 2 : 0,
            thread: recovery.thread,
            resumable: !!recovery.thread,
            reconnecting: !!recovery.thread,
            mediaSize: 0,
          });
        });
      },
    };
  }
}
