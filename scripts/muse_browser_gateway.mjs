import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ChromeProfiles, RequestError } from './chrome_profiles.mjs';
import { MEDIA_PATH, MEDIA_TTL, mediaExtension } from './browser_media_files.mjs';

const buildHash = createHash('sha256');
for (const name of ['muse_browser_gateway.mjs', 'chrome_profiles.mjs', 'browser_media_files.mjs', 'muse_worker_profiles.mjs']) {
  buildHash.update(readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n'));
}
const gatewayBuild = buildHash.digest('hex').slice(0, 16);

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BODY_BYTES = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 128 * 1024;
const MAX_PENDING = 3;
const POOL_PENDING_BASE = 16;
const POOL_PENDING_PER_PROFILE = 8;
const TASK_TTL_MS = MEDIA_TTL;
const MAX_TASKS = 2000;
const MEDIA_EXTENSIONS = {
  image: /\.(png|jpe?g|gif|webp)$/i,
  video: /\.(mp4|webm)$/i,
};

async function jsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new RequestError(413, 'Yêu cầu vượt giới hạn kích thước.');
    }
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw new RequestError(400, 'Yêu cầu phải chứa một đối tượng JSON.');
}

function send(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

function authenticated(request, key) {
  const actual = Buffer.from(request.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + key);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function imageAttachment(value) {
  if (!value) return [];
  const match = typeof value === 'string'
    && /^data:image\/(?:png|jpe?g|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new RequestError(422, 'Chế độ Browser cần ảnh tham chiếu tải lên Studio.');
  const [, encoded] = match;
  if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
    throw new RequestError(413, 'Ảnh tham chiếu vượt quá 20 MB.');
  }
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length > MAX_IMAGE_BYTES) throw new RequestError(413, 'Ảnh tham chiếu vượt quá 20 MB.');
  const format = mediaExtension(buffer.subarray(0, 16), 'image');
  if (!format) throw new RequestError(422, 'Ảnh tham chiếu không đúng định dạng.');
  const subtype = format === 'jpg' ? 'jpeg' : format;
  return [{ buffer, mimeType: 'image/' + subtype, name: 'reference.' + format }];
}

function mediaPrompt(data, kind) {
  const prompt = typeof data.prompt === 'string' && data.prompt.trim();
  if (!prompt || prompt.length > 50000) throw new RequestError(422, 'Prompt tạo media không hợp lệ.');
  const ratio = data.aspect_ratio || data.size || '16:9';
  if (typeof ratio !== 'string' || !/^\d{1,4}[:x]\d{1,4}$/.test(ratio)) {
    throw new RequestError(422, 'Tỷ lệ khung hình không hợp lệ.');
  }
  const duration = Number(data.duration ?? 5);
  if (kind === 'video' && (!Number.isInteger(duration) || duration < 1 || duration > 60)) {
    throw new RequestError(422, 'Thời lượng video không hợp lệ.');
  }
  const format = kind === 'video' ? 'MP4 video, ' + duration + ' seconds' : 'image';
  const attachment = data.reference_image ? ' Use the attached reference image.' : '';
  return 'Generate and attach an actual ' + format + ', aspect ratio ' + ratio
    + '.' + attachment + ' Return the generated media file in this chat.\n\n' + prompt;
}

function chatPrompt(messages) {
  if (!Array.isArray(messages)) throw new RequestError(422, 'Thiếu danh sách messages.');
  const prompt = messages
    .filter(message => message && (message.role === 'system' || message.role === 'user'))
    .map(message => typeof message.content === 'string' ? message.content.trim() : '')
    .filter(Boolean).join('\n\n');
  if (!prompt || prompt.length > 120000) throw new RequestError(422, 'Nội dung chat không hợp lệ.');
  return prompt;
}

function textLinks(text) {
  return text.match(/https:\/\/[^\s<>\x22'\x60()\[\]]+/g) || [];
}

// Soft routing hint (usually a film id): keeps one film on one browser while that browser is idle.
function affinityOf(data) {
  return typeof data.affinity === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(data.affinity)
    ? data.affinity : undefined;
}

function mediaLink(values, kind) {
  for (const value of values) {
    try {
      const url = new URL(value);
      if (url.origin === 'https://muse.ai' && !url.username && !url.password
          && url.pathname.startsWith('/files/') && MEDIA_EXTENSIONS[kind].test(url.pathname)) {
        return url.href;
      }
    } catch {}
  }
  return null;
}

async function requireBrowser(driver) {
  const state = await driver.status();
  if (state.reload) {
    throw new RequestError(503, 'Hãy tải lại tiện ích AI Movie Studio – Muse Profile rồi mở lại tab Muse.');
  }
  if (!state.loggedIn || !state.composerReady) {
    throw new RequestError(503, 'Mở tab Muse của gateway hoặc profile đã chọn và đăng nhập.');
  }
}

async function generate(driver, prompt, files, kind, mediaFiles, { chatTimeoutMs = 35000, chatMode = 'side', recovery } = {}) {
  if (!recovery?.thread) await requireBrowser(driver);
  const timeoutMs = kind === 'video' ? 525000 : kind ? 105000 : chatTimeoutMs;
  let before = null;
  let result;
  const started = Date.now();
  if (driver.run) {
    result = await driver.run(prompt, files, timeoutMs, kind, recovery);
  } else {
    if (chatMode === 'main') {
      const main = await driver.openChat('https://muse.ai/');
      if (new URL(main.url).pathname !== '/') throw new RequestError(502, 'Muse chưa mở được chat chính.');
      before = await driver.readChat(100);
    } else {
      await driver.newChat();
      if (kind) before = await driver.readChat(20);
    }
    result = await driver.chat(prompt, { files, timeoutMs });
    if (chatMode === 'main' && result.threadUrl !== before.threadUrl) {
      throw new RequestError(502, 'Muse đã đổi cuộc trò chuyện trong lúc xử lý chat chính.');
    }
  }
  if (result.needsApproval) throw new RequestError(409, 'Muse đang chờ xác nhận trong Chrome.');
  if (result.retryable) {
    const error = new RequestError(503, result.error);
    error.retryable = true;
    throw error;
  }
  if (result.timedOut && !(kind && before)) throw new RequestError(504, 'Muse phản hồi quá thời gian chờ.');
  if (result.error) {
    const detail = String(result.error).replace(/\s+/g, ' ').trim().slice(0, 300);
    const error = new RequestError(502, detail ? 'Muse Browser: ' + detail : 'Muse báo lỗi. Kiểm tra cuộc trò chuyện trong Chrome.');
    if (result.lookupExhausted) error.code = 'turn_unconfirmed';
    throw error;
  }

  if (kind && result.mediaUrl?.startsWith(MEDIA_PATH)) return result.mediaUrl;

  const reply = result.reply || '';
  if (!kind) {
    if (!reply.trim()) throw new RequestError(502, 'Muse trả về phản hồi rỗng.');
    return reply;
  }
  const earlierLinks = new Set(textLinks(prompt));
  for (const message of before?.messages || []) {
    for (const link of [...textLinks(message.text || ''), ...(message.media || [])]) earlierLinks.add(link);
  }
  const links = [...textLinks(reply), ...(result.media || [])];
  const remaining = started + timeoutMs - Date.now();
  const waitUntil = Date.now() + Math.max(0, Math.min(remaining, kind === 'image' ? 25000 : 60000));
  const triedBlobs = new Set();
  do {
    if (before) {
      const after = await driver.readChat(20);
      if (after.threadUrl === result.threadUrl) {
        const appended = after.threadUrl === before.threadUrl ? after.count - before.count : after.count;
        if (appended > 0) {
          for (const message of after.messages.slice(-appended)) {
            if (message.role === 'assistant' && Array.isArray(message.media)) links.push(...message.media);
          }
        }
      }
    }
    const freshLinks = [...new Set(links)].filter(link => !earlierLinks.has(link));
    const url = mediaLink(freshLinks, kind);
    if (url) return url;
    if (!before || typeof driver.downloadMedia !== 'function') break;
    const blobs = freshLinks.filter(link => link.startsWith('blob:') && !triedBlobs.has(link));
    for (const blob of blobs) triedBlobs.add(blob);
    const saved = await mediaFiles.fromMuseDriver(driver, blobs, kind);
    if (saved) return saved;
    if (Date.now() >= waitUntil) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  } while (Date.now() < waitUntil);
  if (result.timedOut) throw new RequestError(504, 'Muse phản hồi quá thời gian chờ.');
  const detail = reply.replace(/\s+/g, ' ').trim().slice(0, 220);
  throw new RequestError(502, detail
    ? 'Muse chưa tạo được tệp media (' + detail + ')'
    : 'Muse chưa trả về tệp media của yêu cầu này.');
}

function readJournal(file) {
  const records = JSON.parse(readFileSync(file, 'utf8'));
  const ids = new Set();
  if (!Array.isArray(records)) throw new SyntaxError('Expected a task array');
  for (const task of records) {
    if (!task || typeof task.id !== 'string' || !/^[a-f0-9-]{36}$/.test(task.id) || ids.has(task.id)
        || !['image','video'].includes(task.kind)
        || !['queued','in_progress','completed','failed'].includes(task.status)
        || (task.url != null && typeof task.url !== 'string')
        || (task.status === 'completed' && !task.url)
        || (task.finished != null && !Number.isFinite(task.finished))
        || (task.thread != null && !/^https:\/\/muse\.ai(?:\/|$)/.test(task.thread))
        || (task.thread != null && (typeof task.thread !== 'string' || !Number.isFinite(task.deadlineAt)))) {
      throw new SyntaxError('Invalid task record');
    }
    ids.add(task.id);
  }
  return records;
}

function recoverJournal(file) {
  let damaged = false;
  for (const path of [file, file + '.bak']) {
    try {
      const records = readJournal(path);
      if (path !== file) console.warn('Muse: phục hồi nhật ký từ bản sao.');
      return records;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      // Permissions and transient I/O errors must never be treated as an empty queue.
      if (!(error instanceof SyntaxError)) throw error;
      renameSync(path, path + '.corrupt-' + randomUUID());
      damaged = true;
    }
  }
  if (damaged) console.error('Muse: nhật ký hỏng, không tự gửi lại các yêu cầu cũ. Kiểm tra các bản .corrupt trong _settings.');
  return [];
}

function saveSnapshot(path, data) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, data, { mode: 0o600, flush: true });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Only completed dispatches of the same type are comparable. Ignore queue time.
export function estimateMediaTime(tasks, kind, now = Date.now()) {
  const samples = new Map();
  for (const task of tasks) {
    if (task.kind !== kind || !task.profileId || !task.dispatchedAt ||
        !task.finished || now - task.finished > 3600000) continue;
    const ms = task.status === 'failed' ? 300000 :
      Math.min(300000, Math.max(1000, task.finished - task.dispatchedAt));
    const s = samples.get(task.profileId) || { count: 0, mean: ms };
    s.mean = s.mean * 0.65 + ms * 0.35;
    s.count++;
    samples.set(task.profileId, s);
  }
  const result = new Map();
  for (const [id, s] of samples) if (s.count >= 2) result.set(id, Math.round(s.mean));
  return result;
}

export function createGateway(driver, key, { profiles = new ChromeProfiles(), openSeparate = () => {}, wakeWaitMs = 45_000, openWorkers = null } = {}) {
  if (!key) throw new Error('Đặt MUSE_BROWSER_KEY trước khi khởi động gateway Browser.');
  const tasks = new Map();
  const submissions = new Map();
  const journal = profiles.file && join(dirname(profiles.file), 'browser-submissions.json');
  let closing = false;
  function persist() {
    if (!journal || closing) return;
    const data = JSON.stringify([...tasks.values()]);
    mkdirSync(dirname(journal), { recursive: true });
    saveSnapshot(journal, data);
    // Both files must reflect the same checkpoint before acknowledging Send.
    saveSnapshot(journal + '.bak', data);
  }
  function observation(task) {
    return { commandId: task.id, thread: task.thread, deadlineAt: task.deadlineAt, chatMode: task.chatMode,
      replySeen: !!task.replyAt, finalLookup: !!task.finalLookupAt,
      note(field) {
        if (task[field]) return;
        task[field] = Date.now();
        try { persist(); } catch (error) { console.error('Muse progress:', error.message); }
      },
      checkpoint(thread, deadlineAt) {
        // Persist before /extension/begin acknowledges that the tab may click Send.
        const original = { thread: task.thread, deadlineAt: task.deadlineAt, beginAt: task.beginAt };
        task.beginAt ??= Date.now();
        Object.assign(task, { thread, deadlineAt });
        try { persist(); } catch (error) { Object.assign(task, original); throw error; }
      } };
  }
  function markFinished(task) {
    task.finished = Date.now();
    try {
      persist();
    } catch (error) {
      // The in-memory result remains available. A prior submission checkpoint
      // also remains usable after restart if the terminal write failed.
      console.error('Không lưu được kết quả tác vụ Muse Browser:', error.message);
    }
  }
  function verifyResult(task) {
    if (task.status !== 'completed' || !task.url?.startsWith(MEDIA_PATH)) return;
    if (profiles.mediaFiles.lookup(task.url.slice(MEDIA_PATH.length))) {
      delete task.waitForOriginalUntil;
      return;
    }
    // A client still needs the file. Re-open the exact submitted turn once
    // on its original free worker. No prompt, files or Send action are issued.
    const lane = profiles.pool ? task.profileId : 'solo';
    if (!closing && !task.recoveryAt && task.thread && task.profileId
        && profiles.saved.profiles.some(p => p.id === task.profileId)
        && (profiles.pool || profiles.saved.selected === task.profileId)) {
      // A temporarily leased or reconnecting original browser is not evidence
      // of permanent media loss. Polling clients retry without a new request.
      if (lanes.has(lane) || !profiles.readiness(task.profileId).ready || profiles.pending.has(task.profileId)) {
        task.waitForOriginalUntil ??= Date.now() + 180000;
        if (Date.now() < task.waitForOriginalUntil) return;
      } else {
        const previous = { ...task };
        const now = Date.now();
        Object.assign(task, { recoveryAt: now, deadlineAt: now + 180000, status: 'in_progress' });
        delete task.url;
        delete task.finished;
        try { persist(); } catch (error) {
          Object.assign(task, previous);
          delete task.recoveryAt;
          throw error;
        }
        restore(task);
        return;
      }
    }
    task.status = 'failed';
    task.error = 'Tệp Muse đã hết hạn hoặc không còn trên máy. Kiểm tra lượt gốc trong Muse trước khi dựng lại.';
    task.error_code = 'media_unavailable';
    delete task.url;
    try { persist(); } catch (error) { console.error('Muse cache status:', error.message); }
  }
  const queue = [];
  // Process-local evidence only. A restart or extension change needs a fresh
  // smoke test. Never expose prompts, reply content or media locations.
  const delivery = new Map();
  async function trackedGeneration(driver, type, generateOnce) {
    if (!driver.profileId) return generateOnce();
    const profile = driver.profileId;
    const version = profiles.online.get(profile)?.extensionVersion;
    const started = Date.now();
    let ok = false;
    try {
      const result = await generateOnce();
      ok = true;
      return result;
    } finally {
      const recent = delivery.get(profile) || {};
      recent[type] = { ok, version, finished_ms: Date.now(), duration_ms: Date.now() - started };
      delivery.set(profile, recent);
    }
  }
  function poolReport() {
    const now = Date.now();
    const report = profiles.list();
    const stats = new Map();
    for (const task of tasks.values()) {
      if (!task.profileId || !task.finished || now - task.finished >= TASK_TTL_MS) continue;
      const entry = stats.get(task.profileId) || { completed: 0, failed: 0, elapsed: 0 };
      if (task.status === 'completed') {
        entry.completed++;
        entry.elapsed += Math.max(0, task.finished - (task.dispatchedAt || task.finished));
      } else if (task.status === 'failed') entry.failed++;
      stats.set(task.profileId, entry);
    }
    for (const profile of report.profiles) {
      if (delivery.has(profile.id)) profile.last_delivery = delivery.get(profile.id);
      const entry = stats.get(profile.id);
      if (entry) profile.media_stats = {
        completed: entry.completed, failed: entry.failed,
        avg_seconds: entry.completed ? Math.round(entry.elapsed / entry.completed / 1000) : null,
      };
    }
    return { ...report, queued: queue.length, gateway_build: gatewayBuild };
  }
  const currentDriver = () => profiles.activeDriver(driver);
  // One lane per browser. In pool mode every ready Chrome profile is its own lane, so as many
  // requests run at once as there are profiles; otherwise a single shared lane ('solo').
  const lanes = new Set();
  const isBusy = () => lanes.size > 0;
  const POOL_EMPTY = 'Mở tab Muse trong ít nhất một profile Chrome đã ghép nối.';
  let wakeDrainPromise = null;
  let nextLaunch = 0;
  function waitForPool() {
    if (!profiles.onlineProfiles().length && openWorkers && Date.now() >= nextLaunch) {
      nextLaunch = Date.now() + Math.min(wakeWaitMs, 30000);
      try { openWorkers(); } catch (error) { console.error('Muse startup:', error.message); }
    }
    return profiles.waitForReady(wakeWaitMs, undefined, !!openWorkers);
  }

  function ensureWakeThenDrain() {
    if (!profiles.pool || !queue.length) return;
    if (profiles.readyProfiles().length) {
      drain();
      return;
    }
    if (!profiles.onlineProfiles().length && !openWorkers) {
      for (const item of queue.splice(0)) item.fail(new RequestError(503, POOL_EMPTY));
      return;
    }
    profiles.requestWake();
    if (!wakeDrainPromise) {
      wakeDrainPromise = waitForPool().then(recovered => {
        wakeDrainPromise = null;
        if (recovered || profiles.readyProfiles().length) {
          drain();
          return;
        }
        for (const item of queue.splice(0)) {
          item.fail(new RequestError(503, POOL_EMPTY));
        }
      });
    }
  }

  async function ensureAvailableProfile() {
    if (profiles.pool && !profiles.readyProfiles().length) {
      const recovered = await waitForPool();
      if (!recovered) throw new RequestError(503, POOL_EMPTY);
    } else if (!profiles.pool && profiles.saved.selected) {
      const state = profiles.readiness(profiles.saved.selected);
      if (!state.ready && state.online) await profiles.waitForReady(wakeWaitMs, profiles.saved.selected);
    }
  }

  function lease(affinity, kind) {
    if (profiles.pool) {
      const got = profiles.acquire(affinity, lanes, kind && estimateMediaTime(tasks.values(), kind));
      if (got) lanes.add(got.id);
      return got;
    }
    if (lanes.has('solo')) return null;
    lanes.add('solo');
    return { id: 'solo', name: undefined, driver: currentDriver() };
  }

  // Track every browser operation, including the reply read, on the lane that owns it.
  function drain() {
    if (closing) return;
    if (profiles.pool && queue.length && !profiles.readyProfiles().length) {
      if (!profiles.onlineProfiles().length && !openWorkers) {
        for (const item of queue.splice(0)) item.fail(new RequestError(503, POOL_EMPTY));
      } else {
        ensureWakeThenDrain();
      }
      return;
    }
    for (let index = 0; index < queue.length;) {
      const item = queue[index];
      const got = lease(item.affinity, item.kind);
      if (!got) {
        if (!profiles.pool) return;
        index++;
        continue;
      }
      queue.splice(index, 1);
      Promise.resolve().then(() => item.run(got)).then(item.fulfill, item.fail).finally(() => {
        lanes.delete(got.id);
        drain();
      });
    }
  }

  function schedule(run, { affinity, priority = false, kind } = {}) {
    const pool = profiles.pool;
    if (pool) {
      const readyCount = profiles.readyProfiles().length;
      const onlineCount = profiles.onlineProfiles().length;
      if (readyCount < onlineCount) profiles.requestWake();
      if (!readyCount && !onlineCount && !openWorkers) throw new RequestError(503, POOL_EMPTY);
    }
    const baseCount = pool ? Math.max(profiles.readyProfiles().length, profiles.onlineProfiles().length) : 0;
    const limit = pool ? POOL_PENDING_BASE + baseCount * POOL_PENDING_PER_PROFILE : MAX_PENDING;
    if (queue.length >= limit) throw new RequestError(429, 'Hàng đợi Muse Browser đã đầy.');
    return new Promise((fulfill, fail) => {
      const item = { run, fulfill, fail, affinity, kind };
      item.priority = priority;
      item.added = Date.now();
      // Preserve FIFO within priority chat and bound how long it can overtake renders.
      const next = priority ? queue.findIndex(q => !q.priority && item.added - q.added < 60000) : -1;
      if (next < 0) queue.push(item);
      else queue.splice(next, 0, item);
      drain();
    });
  }

  // Only unsent, queued requests need their payload after a restart. Never
  // replay a request once its dispatch checkpoint has reached disk.
  function spool(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid task ID');
    return join(dirname(journal), id + '.queued.json');
  }
  function forgetPayload(task) {
    if (!journal) return;
    try { rmSync(spool(task.id), { force: true }); }
    catch (error) { console.error('Muse queue cleanup:', error.message); }
  }
  function submit(data, kind, key, restored = null) {
    if (key !== undefined && (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key))) {
      throw new RequestError(422, 'Mã gửi lại tác vụ Browser không hợp lệ.');
    }
    const submission = key && kind + ':' + key;
    const fingerprint = key && createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const previous = submission && submissions.get(submission);
    if (previous && tasks.has(previous.id)) {
      if (fingerprint !== previous.fingerprint) throw new RequestError(409, 'Yêu cầu gửi lại khác yêu cầu ban đầu.');
      const known = tasks.get(previous.id);
      verifyResult(known);
      return { id: previous.id, status: known.waitForOriginalUntil && known.status === 'completed' && !known.recoveryAt
        ? 'in_progress' : known.status, error: known.error, error_code: known.error_code };
    }
    const prompt = mediaPrompt(data, kind);
    const files = imageAttachment(data.reference_image);
    const id = restored?.id || randomUUID();
    const chatMode = restored?.chatMode || profiles.chatMode;
    const task = restored || { id, status: 'queued', kind, progress: null, submission, fingerprint, chatMode, queuedAt: Date.now() };
    const run = async lease => {
      if (closing) throw new RequestError(503, 'Gateway đang dừng.');
      if (!profiles.pool) await ensureAvailableProfile();
      task.status = 'in_progress';
      task.progress = lease.driver.progress;
      task.account = lease.name;
      task.profileId = lease.driver.profileId;
      task.dispatchedAt = Date.now();
      persist();
      forgetPayload(task);
      task.url = await trackedGeneration(lease.driver, kind, () =>
        generate(lease.driver, prompt, files, kind, profiles.mediaFiles, { chatMode, recovery: observation(task) }));
    };
    const options = { affinity: affinityOf(data), kind };
    let scheduled;
    try {
      if (journal && !restored) {
        mkdirSync(dirname(journal), { recursive: true });
        writeFileSync(spool(id), JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      }
      tasks.set(id, task);
      if (!restored) persist();
      scheduled = schedule(run, options);
    } catch (error) {
      tasks.delete(id);
      forgetPayload(task);
      if (!restored) persist();
      throw error;
    }
    scheduled.catch(error => {
      // The first browser never received a command, so the same task may use a recovered or free profile.
      if (!error.retryable || !profiles.pool || task.thread || task.beginAt) throw error;
      task.status = 'queued';
      task.progress = null;
      return schedule(run, options);
    }).then(() => {
      task.status = 'completed';
    }, error => {
      task.status = 'failed';
      if (error.code === 'turn_unconfirmed') task.error_code = error.code;
      task.error = error instanceof RequestError ? error.message : 'Lỗi kết nối trình duyệt Muse.';
    }).finally(() => { markFinished(task); if (!closing) forgetPayload(task); });
    if (submission) submissions.set(submission, { id, fingerprint });
    for (const [taskId, old] of tasks) {
      if (old.finished && (Date.now() - old.finished > TASK_TTL_MS || tasks.size > MAX_TASKS)) {
        tasks.delete(taskId);
        if (old.submission) submissions.delete(old.submission);
      }
    }
    return { id, status: 'queued' };
  }

  const deferredRestores = new Map();
  function restore(record) {
    if (record.finished && Date.now() - record.finished > TASK_TTL_MS) return;
    tasks.set(record.id, record);
    if (record.submission) submissions.set(record.submission, { id: record.id, fingerprint: record.fingerprint });
    if (record.finished) return;
    if (!record.thread) {
      if (!record.dispatchedAt && record.status === 'queued' && Date.now() - record.queuedAt < 1800000) {
        try {
          const data = JSON.parse(readFileSync(spool(record.id), 'utf8'));
          if (record.fingerprint && createHash('sha256').update(JSON.stringify(data)).digest('hex') !== record.fingerprint)
            throw new Error('Queued payload mismatch');
          submit(data, record.kind, undefined, record);
          return;
        } catch (error) { console.error('Muse queue restore:', error.message); }
      }
      tasks.set(record.id, record);
      forgetPayload(record);
      Object.assign(record, { status: 'failed', finished: Date.now(), error: record.dispatchedAt
        ? 'Gián đoạn khi chuyển lệnh. Kiểm tra Muse trước khi tạo lại.'
        : 'Chưa gửi lệnh. Hàng đợi hết hạn hoặc không thể phục hồi.' });
      return;
    }
    const profile = profiles.saved.profiles.find(item => item.id === record.profileId);
    if (!profile || !record.thread || Date.now() >= record.deadlineAt) {
      Object.assign(record, { status: 'failed', finished: Date.now(), error: 'Đã hết hạn hoặc profile theo dõi lượt Muse đã bị gỡ.' });
      return;
    }
    const lane = profiles.pool ? profile.id : 'solo';
    if (lanes.has(lane)) {
      if (!deferredRestores.has(lane)) deferredRestores.set(lane, []);
      deferredRestores.get(lane).push(record);
      return;
    }
    lanes.add(lane);
    profiles.mediaFiles.discard(record.id);
    const driver = profiles.profileDriver(profile.id);
    record.progress = driver.progress;
    trackedGeneration(driver, record.kind, () =>
      generate(driver, '', [], record.kind, profiles.mediaFiles, { recovery: observation(record) })).then(url => {
      delete record.error;
      delete record.error_code;
      Object.assign(record, { status: 'completed', url });
    }, error => {
      Object.assign(record, { status: 'failed', error: error.message });
      if (error.code === 'turn_unconfirmed') record.error_code = error.code;
    }).finally(() => {
      markFinished(record);
      lanes.delete(lane);
      const waiting = deferredRestores.get(lane);
      while (!closing && !lanes.has(lane) && waiting?.length) restore(waiting.shift());
      if (!waiting?.length) deferredRestores.delete(lane);
      drain();
    });
  }

  if (journal) {
    const records = recoverJournal(journal);
    // Reserve all observation lanes before dispatching waiting work.
    for (const record of records) if (record.thread || record.finished) restore(record);
    for (const record of records) if (!record.thread && !record.finished) restore(record);
    if (records.length) persist();
  }

  const server = http.createServer(async (request, response) => {
    const path = (request.url || '').split('?', 1)[0];
    try {
      if (request.method === 'POST' && path === '/extension/pair') {
        return send(response, 201, profiles.pair(await jsonBody(request), !isBusy() && !queue.length));
      }
      if (request.method === 'POST' && ['/extension/poll', '/extension/begin', '/extension/result', '/extension/video-chunk', '/extension/media-chunk'].includes(path)) {
        const id = profiles.authenticate(request.headers.authorization);
        const data = await jsonBody(request);
        let result;
        if (path === '/extension/poll') {
          result = profiles.poll(id, data);
          if (!data.watchdog && !result.command && profiles.claimComposerRecovery(id)) {
            result = { ...result, recover: 'wake_reload', releaseLease: true };
          }
          // Other lanes can still be rendering when a previously offline worker returns.
          if (queue.length && profiles.pool && !data.watchdog && !result.command
              && !lanes.has(id) && profiles.readiness(id).ready) drain();
        }
        else if (path === '/extension/begin') result = profiles.begin(id, data);
        else if (path.endsWith('-chunk')) result = await profiles.appendMedia(id, data);
        else result = await profiles.finish(id, data);
        return send(response, 200, result);
      }
      if (!authenticated(request, key)) return send(response, 401, { error: 'Khóa Browser không hợp lệ.' });

      if (request.method === 'GET' && path.startsWith(MEDIA_PATH)) {
        if (!profiles.mediaFiles.serve(path.slice(MEDIA_PATH.length), request, response)) {
          return send(response, 404, { error: 'Tệp media Browser đã hết hạn hoặc không tồn tại.' });
        }
        return;
      }
      if (request.method === 'GET' && path === '/admin/chrome-profiles') {
        return send(response, 200, poolReport());
      }
      if (request.method === 'POST' && path === '/admin/chrome-profiles/pair') {
        return send(response, 200, profiles.issueCode());
      }
      if (request.method === 'POST' && path === '/admin/chrome-profiles/recover-idle') {
        const { id } = await jsonBody(request);
        profiles.recoverIdleWorker(id);
        return send(response, 202, { scheduled: true });
      }
      if (request.method === 'POST' && path === '/admin/chrome-profiles/open') {
        const { restoreProfile, launchMissing } = await jsonBody(request);
        const workers = profiles.list().profiles;
        if (!workers.length) throw new RequestError(409, 'Chưa ghép nối profile Muse.');
        const scheduled = profiles.requestOpen(restoreProfile);
        const missing = workers.filter(p => !p.online && !p.busy).length;
        if (launchMissing === true && restoreProfile === undefined && missing && openWorkers && Date.now() >= nextLaunch) {
          nextLaunch = Date.now() + 30000;
          openWorkers();
        }
        return send(response, 202, { ok: true, scheduled, missing });
      }
      if (request.method === 'POST' && path === '/admin/chrome-profiles/wake') {
        profiles.requestWake();
        return send(response, 200, { woke: true, ...profiles.list() });
      }
      if (request.method === 'PUT' && path === '/admin/chrome-profiles/selection') {
        const { id } = await jsonBody(request);
        if (isBusy() || queue.length) throw new RequestError(409, 'Đợi yêu cầu Muse hiện tại kết thúc rồi đổi profile.');
        const result = profiles.select(id);
        if (id === null) openSeparate();
        return send(response, 200, result);
      }
      if (request.method === 'PUT' && path === '/admin/chrome-profiles/chat-mode') {
        const { mode } = await jsonBody(request);
        if (isBusy() || queue.length) throw new RequestError(409, 'Đợi yêu cầu Muse hiện tại kết thúc rồi đổi chế độ chat.');
        return send(response, 200, profiles.selectChatMode(mode));
      }
      if (request.method === 'PUT' && path === '/admin/chrome-profiles/pool') {
        const { enabled } = await jsonBody(request);
        if (isBusy() || queue.length) throw new RequestError(409, 'Đợi yêu cầu Muse hiện tại kết thúc rồi đổi chế độ chạy song song.');
        return send(response, 200, profiles.selectPool(enabled));
      }
      if (request.method === 'DELETE' && path.startsWith('/admin/chrome-profiles/')) {
        const id = path.split('/').at(-1);
        if (isBusy() || queue.length) throw new RequestError(409, 'Đợi yêu cầu Muse hiện tại kết thúc rồi xóa profile.');
        const result = profiles.remove(id);
        if (result.selected === null) openSeparate();
        return send(response, 200, result);
      }
      if (request.method === 'GET') {
        if (path === '/admin/accounts') {
          if (profiles.pool) {
            const accounts = profiles.readyProfiles().map(({ id, name }) => ({
              id, name, enabled: true, busy: lanes.has(id),
            }));
            return send(response, 200, {
              accounts, stats: { total: accounts.length, busy: lanes.size },
              ready: accounts.length > 0, pool: true,
              error: accounts.length ? '' : POOL_EMPTY,
            });
          }
          const state = await currentDriver().status();
          const ready = Boolean(state.loggedIn && state.composerReady);
          const accounts = ready ? [{ id: 'browser', enabled: true }] : [];
          return send(response, 200, {
            accounts, stats: { total: accounts.length }, ready,
            error: ready ? '' : state.reload
              ? 'Hãy tải lại tiện ích AI Movie Studio – Muse Profile rồi mở lại tab Muse.'
              : profiles.saved.selected
              ? 'Mở tab Muse của Studio trong profile Chrome đã chọn.'
              : 'Mở Chrome của gateway và đăng nhập Muse.',
          });
        }
        const match = /^\/v1\/(videos|images\/tasks)\/([a-f0-9-]+)$/.exec(path);
        if (match) {
          const task = tasks.get(match[2]);
          if (task?.finished && Date.now() - task.finished > TASK_TTL_MS) {
            tasks.delete(match[2]);
            if (task.submission) submissions.delete(task.submission);
          }
          if (!tasks.has(match[2]) || task.kind !== (match[1] === 'videos' ? 'video' : 'image')) {
            throw new RequestError(404, 'Không tìm thấy task Browser.');
          }
          verifyResult(task);
          if (task.status === 'completed' && task.waitForOriginalUntil && !task.recoveryAt) {
            return send(response, 200, { id: task.id, status: 'in_progress',
              observation_deadline: task.waitForOriginalUntil / 1000,
              message: 'Chờ đúng profile Muse lấy lại tệp cũ, không gửi lệnh mới' });
          }
          const { id, status, error, error_code, url } = task;
          const message = status === 'in_progress' ? task.progress?.() : null;
          return send(response, 200, {
            id, status, error, error_code, url, ...(message ? { message } : {}),
            ...(task.deadlineAt && !task.finished ? { observation_deadline: task.deadlineAt / 1000 } : {}),
            ...(task.account && status === 'in_progress' ? { account: task.account } : {}),
            ...(task.kind === 'video' && url ? { video_url: url } : {}),
          });
        }
      }
      if (request.method === 'POST') {
        if (path === '/v1/videos' || path === '/v1/images/tasks') {
          const data = await jsonBody(request);
          return send(response, 202, submit(data, path === '/v1/videos' ? 'video' : 'image', request.headers['idempotency-key']));
        }
        if (path === '/v1/images/generations') {
          const data = await jsonBody(request);
          if (data.async === true) return send(response, 202, submit(data, 'image', request.headers['idempotency-key']));
          if (!profiles.pool && isBusy()) throw new RequestError(429, 'Muse Browser đang xử lý yêu cầu khác.');
          await ensureAvailableProfile();
          const prompt = mediaPrompt(data, 'image');
          const files = imageAttachment(data.reference_image);
          const url = await schedule(
            lease => trackedGeneration(lease.driver, 'image', () =>
              generate(lease.driver, prompt, files, 'image', profiles.mediaFiles, { chatMode: profiles.chatMode })),
            { affinity: affinityOf(data) },
          );
          return send(response, 200, { data: [{ url }] });
        }
        if (path === '/v1/chat/completions') {
          const data = await jsonBody(request);
          if (!profiles.pool && isBusy()) throw new RequestError(429, 'Muse Browser đang xử lý yêu cầu khác.');
          await ensureAvailableProfile();
          const seconds = Number.isFinite(data.timeout) ? Math.max(1, Math.min(360, data.timeout)) : 35;
          const prompt = chatPrompt(data.messages);
          const files = imageAttachment(data.reference_image);
          // Script writing jumps the queue so it is not stuck behind a long image/video backlog.
          const content = await schedule(
            lease => {
              if (response.destroyed) throw new RequestError(408, 'Studio đã ngừng chờ lượt chat trong hàng đợi.');
              return trackedGeneration(lease.driver, files.length ? 'vision' : 'chat', () =>
                generate(lease.driver, prompt, files, null, profiles.mediaFiles, { chatTimeoutMs: seconds * 1000, chatMode: profiles.chatMode }));
            },
            { affinity: affinityOf(data), priority: true },
          );
          return send(response, 200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
        }
      }
      return send(response, 404, { error: 'Endpoint Browser không tồn tại.' });
    } catch (error) {
      const expected = error instanceof RequestError;
      return send(response, expected ? error.status : 502, {
        error: expected ? error.message : 'Lỗi kết nối trình duyệt Muse.',
      });
    }
  });
  server.on('close', () => { closing = true; profiles.close(); });
  return server;
}

async function main() {
  const { MUSE_CHAT_MCP_DIR, MUSE_BROWSER_KEY, MUSE_BROWSER_PORT = '18787' } = process.env;
  if (!MUSE_CHAT_MCP_DIR) throw new Error('Đặt MUSE_CHAT_MCP_DIR trỏ tới thư mục Muse-Chat-MCP.');
  if (!MUSE_BROWSER_KEY) throw new Error('Đặt MUSE_BROWSER_KEY trước khi chạy gateway Browser.');
  const port = Number(MUSE_BROWSER_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MUSE_BROWSER_PORT không hợp lệ.');
  const { driver } = await import(pathToFileURL(join(resolve(MUSE_CHAT_MCP_DIR), 'muse-driver.mjs')).href);
  const profileFile = fileURLToPath(new URL('../workspace/_settings/muse-browser-profiles.json', import.meta.url));
  const mediaDir = process.env.MUSE_BROWSER_MEDIA_DIR?.trim();
  const profiles = new ChromeProfiles(profileFile, mediaDir ? resolve(mediaDir) : undefined);
  let signingIn = false;
  const openSeparate = () => {
    if (signingIn || driver.isRunning()) return;
    signingIn = true;
    driver.login(300000).then(state => {
      console.log(state.loggedIn ? 'Đã đăng nhập Muse.' : 'Hoàn tất đăng nhập trong Chrome.');
    }).catch(error => console.error('Không mở được Chrome:', error.message)).finally(() => { signingIn = false; });
  };
  const openWorkers = process.platform !== 'win32' ? null : () => {
    const child = spawn('cmd.exe', ['/d', '/c', 'start_muse_browsers_silent.bat'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true, stdio: 'ignore',
      env: { ...process.env, MUSE_RECOVER_ONLY: '1' },
    });
    child.on('error', error => console.error('Muse startup:', error.message));
  };
  const server = createGateway(driver, MUSE_BROWSER_KEY, { profiles, openSeparate, openWorkers });
  server.on('error', error => {
    console.error('Không mở được cổng Browser:', error.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log('Muse Browser gateway: http://127.0.0.1:' + port);
    if (process.env.MUSE_BROWSER_OPEN_SEPARATE !== '0' && !profiles.list().selected) openSeparate();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      server.close();
      await driver.close();
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
