import { once } from 'node:events';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createGateway, estimateMediaTime } from './muse_browser_gateway.mjs';
import { ChromeProfiles } from './chrome_profiles.mjs';
import { missingWorkers } from './muse_worker_profiles.mjs';
import { recoveryNeeded, recoveryGuard, listenerMissing, launchService, launchIfMissing } from './muse_pool_watch.mjs';
import { BrowserMediaFiles, MEDIA_TTL } from './browser_media_files.mjs';
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('profile status distinguishes heartbeat, failed delivery and stale evidence', () => {
  const source=readFileSync(new URL('../static/js/app.js',import.meta.url),'utf8');
  const check=runInNewContext('('+source.slice(source.indexOf('function museDeliveryState('),
    source.indexOf('function displayMuseChromeProfiles('))+')');
  const p={ready:true,extension_version:'1.5.35'};
  assert.match(check(p),/Chưa xác minh/);
  p.last_delivery={video:{ok:false}};
  assert.match(check(p),/lỗi/);
  p.last_delivery.video={ok:true,version:'1.5.35',finished_ms:1};
  assert.equal(check(p,2),'');
  assert.match(check(p,3600002),/Chưa xác minh/);
  p.last_delivery.vision={ok:false};
  assert.match(check(p,2),/kiểm tra hình/);
});

test('two supervisors do not start a duplicate gateway', async () => {
  let starts = 0;
  const port = 21000 + process.pid % 12000;
  const reserve = () => launchIfMissing(port, () => starts++, async () => starts === 0);
  await Promise.all([reserve(), reserve()]);
  assert.equal(starts,1);
});

test('media leases learn dispatch time by kind, respect affinity and rotate idle workers', () => {
  const now = Date.now();
  const jobs = [9000, 9000, 3000, 3000].map((ms, i) => ({
    kind: 'video', profileId: i < 2 ? 'a' : 'b', dispatchedAt: now - ms,
    finished: now, queuedAt: now - 60000, status: 'completed'
  }));
  const scores = estimateMediaTime(jobs, 'video', now);
  assert.equal(scores.get('a'), 9000);
  assert.equal(estimateMediaTime(jobs, 'image').size, 0);
  assert.equal(estimateMediaTime(jobs, 'video', now + 3600001).size, 0);
  const pool = new ChromeProfiles();
  pool.readyProfiles = () => [{id: 'a'}, {id: 'b'}];
  pool.profileDriver = id => ({id});
  for (const id of ['a', 'b']) pool.lastUsed.set(id, now - 1000);
  assert.equal(pool.acquire(null, new Set(), scores).id, 'b');
  assert.equal(pool.acquire(null, new Set(['b']), scores).id, 'a');
  pool.affinity.set('film', 'a');
  assert.equal(pool.acquire('film', new Set(), scores).id, 'a');
  pool.lastUsed.set('a', now - 301000);
  assert.equal(pool.acquire(null, new Set(), scores).id, 'a');
});

class FakeBrowser {
  ready = true;
  messages = [];
  sent = [];
  running = 0;
  peak = 0;
  skipMedia = false;
  threadUrl = 'https://muse.ai/chat/test';

  async status() {
    return { loggedIn: this.ready, composerReady: this.ready };
  }

  async newChat() {
    this.messages = [];
  }

  async readChat(limit) {
    return { count: this.messages.length, messages: this.messages.slice(-limit), threadUrl: this.threadUrl };
  }

  async chat(prompt, { files }) {
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    this.sent.push({ prompt, files });
    await new Promise(resolve => setTimeout(resolve, 20));
    this.running--;
    const kind = prompt.startsWith('Generate and attach an actual MP4') ? 'video'
      : prompt.startsWith('Generate and attach an actual image') ? 'image' : null;
    const url = kind === 'video' ? 'https://muse.ai/files/task/movie.mp4' : 'https://muse.ai/files/task/photo.png';
    const reply = kind ? 'Media generated.' : 'Result.';
    this.messages.push({ role: 'user', text: prompt });
    this.messages.push({ role: 'assistant', text: reply, media: kind && !this.skipMedia ? [url] : [] });
    return { reply, threadUrl: this.threadUrl };
  }
}

async function withGateway(driver, callback, options) {
  const server = createGateway(driver, 'fixture-key', options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, data, authorized = true) => fetch(
    'http://127.0.0.1:' + server.address().port + path,
    {
      method: data ? 'POST' : 'GET',
      headers: {
        ...(authorized ? { Authorization: 'Bearer fixture-key' } : {}),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    },
  );
  try {
    await callback(request, 'http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function waitTask(request, path) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const response = await request(path);
    assert.equal(response.status, 200);
    const task = await response.json();
    if (['completed', 'failed'].includes(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Test task did not finish.');
}

test('health reports browser readiness and requires authorization', async () => {
  const driver = new FakeBrowser();
  await withGateway(driver, async request => {
    assert.equal((await request('/admin/accounts', undefined, false)).status, 401);
    driver.ready = false;
    assert.equal((await (await request('/admin/accounts')).json()).ready, false);
    driver.ready = true;
    const health = await (await request('/admin/accounts')).json();
    assert.equal(health.ready, true);
    assert.equal(health.accounts.length, 1);
  });
});

test('a long script request gets the requested 360s budget instead of a 120s cutoff', async () => {
  const driver = new FakeBrowser();
  driver.chat = async (_, opts) => ({ reply: String(opts.timeoutMs) });
  await withGateway(driver, async request => {
    for (const timeout of [35, 360, 720]) {
      const response = await request('/v1/chat/completions', {
        timeout, messages: [{ role: 'user', content: 'Make a short outline.' }],
      });
      assert.equal((await response.json()).choices[0].message.content, String(Math.min(timeout, 360) * 1000));
    }
  });
});

test('Studio can submit and poll media with one active browser operation', async () => {
  const driver = new FakeBrowser();
  await withGateway(driver, async request => {
    const picture = await request('/v1/images/tasks', { prompt: 'A garden.', size: '9:16' });
    const video = await request('/v1/videos', {
      prompt: 'A garden in motion.', duration: 8, size: '16:9',
      reference_image: 'data:image/png;base64,UklGRgAAAABXRUJQ',
    });
    assert.equal(picture.status, 202);
    assert.equal(video.status, 202);
    const imageJob = await picture.json();
    const videoJob = await video.json();
    assert.equal((await request('/v1/videos/' + imageJob.id)).status, 404);
    assert.equal((await waitTask(request, '/v1/images/tasks/' + imageJob.id)).url,
      'https://muse.ai/files/task/photo.png');
    assert.equal((await waitTask(request, '/v1/videos/' + videoJob.id)).video_url,
      'https://muse.ai/files/task/movie.mp4');
    assert.match(driver.sent[1].prompt, /8 seconds, aspect ratio 16:9/);
    assert.equal(driver.sent[1].files[0].mimeType, 'image/webp');
    assert.equal(driver.sent[1].files[0].name, 'reference.webp');
    assert.equal(driver.peak, 1);
  });
});

test('chat and synchronous image results use the Studio contract', async () => {
  const driver = new FakeBrowser();
  await withGateway(driver, async request => {
    const chat = await request('/v1/chat/completions', {
      model: 'muse', messages: [{ role: 'system', content: 'JSON only.' }, { role: 'user', content: 'A script.' }],
    });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, 'Result.');
    assert.equal(driver.sent[0].prompt, 'JSON only.\n\nA script.');
    const image = await request('/v1/images/generations', { prompt: 'A garden.', size: '1:1' });
    assert.equal(image.status, 200);
    assert.equal((await image.json()).data[0].url, 'https://muse.ai/files/task/photo.png');
  });
});

test('a reply without new media fails without reusing an old attachment', async () => {
  const driver = new FakeBrowser();
  driver.newChat = async () => {};
  driver.messages = [{ role: 'assistant', media: ['https://muse.ai/files/old/previous.mp4'] }];
  driver.skipMedia = true;
  await withGateway(driver, async request => {
    const response = await request('/v1/videos', { prompt: 'A new film.' });
    const job = await response.json();
    const failed = await waitTask(request, '/v1/videos/' + job.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Muse chưa tạo được tệp media \(Media generated\.\)/);
  });
});

test('the first paired profile is selected, requires a current extension and reports an approval pause', async () => {
  const driver = new FakeBrowser();
  const tab = 'a1e5c195-4465-45b4-a739-085d55d73576';
  const media = 'https://muse.ai/files/test/profile-video.mp4';
  await withGateway(driver, async (request, base) => {
    function call(path, method, data, token) {
      return fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
    }
    const create = await request('/admin/chrome-profiles/pair', {});
    const { code } = await create.json();
    const pair = await call('/extension/pair', 'POST', { code, name: 'Profile 1230' });
    assert.equal(pair.status, 201);
    const { id, token } = await pair.json();
    assert.equal((await call('/extension/pair', 'POST', { code, name: 'Duplicate' })).status, 401);

    const list = await (await request('/admin/chrome-profiles')).json();
    assert.equal(list.selected, id);
    assert.deepEqual(list.profiles, [{ id, name: 'Profile 1230', online: false, ready: false }]);
    assert.equal((await call('/admin/chrome-profiles/selection', 'PUT', { id }, token)).status, 401);
    const selected = await call('/admin/chrome-profiles/selection', 'PUT', { id }, 'fixture-key');
    assert.equal(selected.status, 200);
    assert.equal((await (await request('/admin/accounts')).json()).ready, false);

    const heartbeat = (state = {}) => call('/extension/poll', 'POST', { tab, ready: true, protocol: 2, ...state }, token);
    await heartbeat({ protocol: 1 });
    const outdated = await (await request('/admin/chrome-profiles')).json();
    assert.equal(outdated.profiles[0].reload, true);
    assert.equal(outdated.profiles[0].ready, false);
    assert.equal((await (await heartbeat()).json()).command, null);
    assert.equal((await (await request('/admin/accounts')).json()).ready, true);
    const created = await request('/v1/videos', { prompt: 'Make a short film.' });
    const task = await created.json();
    const { command } = await (await heartbeat()).json();
    assert.equal(command.kind, 'video');
    assert.match(command.prompt, /Make a short film/);
    await heartbeat({ ready: false, needsApproval: true });
    const paused = await (await request('/v1/videos/' + task.id)).json();
    assert.match(paused.message, /chờ bạn xác nhận/);
    assert.equal((await (await request('/admin/accounts')).json()).ready, true);
    assert.equal((await call('/admin/chrome-profiles/selection', 'PUT', { id: null }, 'fixture-key')).status, 409);

    const wrongTab = await call('/extension/result', 'POST', { id: command.id, tab: 'different-tab', media: [media] }, token);
    assert.equal(wrongTab.status, 404);
    const completed = await call('/extension/result', 'POST', { id: command.id, tab, media: [media] }, token);
    assert.equal(completed.status, 200);
    assert.equal((await waitTask(request, '/v1/videos/' + task.id)).video_url, media);
    assert.equal(driver.sent.length, 0);

    const removed = await call('/admin/chrome-profiles/' + id, 'DELETE', undefined, 'fixture-key');
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { selected: null, profiles: [], chat_mode: 'side', pool: false });
    assert.equal((await heartbeat()).status, 401);
  });
});

test('main chat stays in the home conversation and excludes historical media', async () => {
  const driver = new FakeBrowser();
  const old = 'https://muse.ai/files/old/movie.mp4';
  driver.messages.push({ role: 'assistant', media: [old] });
  driver.openChat = async url => {
    assert.equal(url, 'https://muse.ai/');
    driver.threadUrl = url;
    return { url };
  };
  driver.newChat = async () => assert.fail('main chat must not create a side chat');
  await withGateway(driver, async (request, base) => {
    const response = await fetch(base + '/admin/chrome-profiles/chat-mode', {
      method: 'PUT', headers: { Authorization: 'Bearer fixture-key' }, body: '{"mode":"main"}',
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).chat_mode, 'main');
    const task = await (await request('/v1/videos', { prompt: 'Use the main conversation.' })).json();
    const result = await waitTask(request, '/v1/videos/' + task.id);
    assert.equal(result.video_url, 'https://muse.ai/files/task/movie.mp4');
    assert.deepEqual(driver.messages[0].media, [old]);
  });
});

test('main chat commands require a compatible paired extension and persist the mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-browser-chat-'));
  try {
    const file = join(dir, 'profiles.json');
    const profiles = new ChromeProfiles(file);
    const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Chrome' }, true);
    profiles.selectChatMode('main');

    const restored = new ChromeProfiles(file);
    assert.equal(restored.chatMode, 'main');
    const tab = 'a1e5c195-4465-45b4-a739-085d55d73576';
    const heartbeat = { tab, ready: true, protocol: 2 };
    restored.poll(id, heartbeat);
    const browser = restored.activeDriver(new FakeBrowser());
    assert.equal((await browser.status()).reload, true);

    restored.poll(id, { ...heartbeat, mainChat: true });
    assert.equal((await browser.status()).composerReady, true);
    const done = browser.run('Write a storyboard.', [], 100, null);
    assert.equal(restored.poll(id, heartbeat).command, null);
    const { command } = restored.poll(id, { ...heartbeat, mainChat: true });
    assert.equal(command.chatMode, 'main');
    restored.finish(id, { id: command.id, tab, reply: 'Storyboard' });
    assert.equal((await done).reply, 'Storyboard');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Browser task failures preserve the specific message from Muse', async () => {
  const driver = new FakeBrowser();
  driver.chat = async () => ({ error: '  Chưa tìm thấy   nút gửi trong tab Muse.  ' });
  await withGateway(driver, async request => {
    const created = await request('/v1/videos', { prompt: 'A short video.' });
    const job = await created.json();
    const result = await waitTask(request, '/v1/videos/' + job.id);
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'Muse Browser: Chưa tìm thấy nút gửi trong tab Muse.');
  });
});

test('inline video and WebP are received in chunks and served privately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-browser-media-'));
  const tab = 'b1e5c195-4465-45b4-a739-085d55d73576';
  const contents = Buffer.alloc(1200, 77);
  contents.write('ftyp', 4);
  try {
    await withGateway(new FakeBrowser(), async (request, base) => {
      function send(path, method, data, token, headers = {}) {
        return fetch(base + path, {
          method,
          body: data === undefined ? undefined : JSON.stringify(data),
          headers: { ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        });
      }
      const { code } = await (await request('/admin/chrome-profiles/pair', {})).json();
      const { id, token } = await (await send('/extension/pair', 'POST', { code, name: 'Local profile' })).json();
      await send('/admin/chrome-profiles/selection', 'PUT', { id }, 'fixture-key');
      const poll = () => send('/extension/poll', 'POST', { tab, ready: true, protocol: 2 }, token);
      await poll();
      const video = await (await request('/v1/videos', { prompt: 'A short video with no share URL.' })).json();
      const { command } = await (await poll()).json();
      assert.equal(command.kind, 'video');
      const chunk = { id: command.id, tab, data: contents.subarray(0, 600).toString('base64') };
      assert.equal((await send('/extension/video-chunk', 'POST', { ...chunk, offset: 1 }, token)).status, 409);
      assert.deepEqual(await (await send('/extension/video-chunk', 'POST', { ...chunk, offset: 0 }, token)).json(), { size: 600 });
      await send('/extension/video-chunk', 'POST', { ...chunk, offset: 600, data: contents.subarray(600).toString('base64') }, token);
      assert.equal((await send('/extension/result', 'POST', { id: command.id, tab, videoUploaded: true }, token)).status, 200);
      const done = await waitTask(request, '/v1/videos/' + video.id);
      assert.equal(done.status, 'completed');
      assert.match(done.video_url, /^\/v1\/browser-media\/[a-f0-9-]+\.mp4$/);
      assert.equal((await send(done.video_url, 'GET')).status, 401);
      const partial = await send(done.video_url, 'GET', undefined, 'fixture-key', { Range: 'bytes=4-7' });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get('content-range'), 'bytes 4-7/1200');
      assert.equal(await partial.text(), 'ftyp');

      const picture = await (await request('/v1/images/tasks', { prompt: 'An inline image.' })).json();
      const imageCommand = (await (await poll()).json()).command;
      assert.equal(imageCommand.kind, 'image');
      const webp = Buffer.alloc(180, 32);
      webp.write('RIFF', 0);
      webp.write('WEBP', 8);
      const imageChunk = { id: imageCommand.id, tab, offset: 0, data: webp.toString('base64') };
      assert.equal((await send('/extension/media-chunk', 'POST', imageChunk, token)).status, 200);
      assert.equal((await send('/extension/result', 'POST', { id: imageCommand.id, tab, mediaUploaded: true }, token)).status, 200);
      const image = await waitTask(request, '/v1/images/tasks/' + picture.id);
      assert.match(image.url, /\.webp$/);
      assert.equal((await send(image.url, 'GET')).status, 401);
      const body = await request(image.url);
      assert.equal(body.headers.get('content-type'), 'image/webp');
      assert.deepEqual(Buffer.from(await body.arrayBuffer()), webp);
      const expired = new Date(Date.now() - MEDIA_TTL - 2000);
      utimesSync(join(dir, image.url.split('/').at(-1)), expired, expired);
      const unavailable = await (await request('/v1/images/tasks/' + picture.id)).json();
      assert.equal(unavailable.status, 'failed');
      assert.equal(unavailable.error_code, 'media_unavailable');
      assert.equal(unavailable.url, undefined);
      const cached = join(dir, done.video_url.split('/').at(-1));
      rmSync(cached);
      assert.equal((await (await request('/v1/videos/' + video.id)).json()).status,'completed');
      rmSync(cached+'.hold');
      rmSync(cached);
      const gone = await (await request('/v1/videos/' + video.id)).json();
      assert.equal(gone.status, 'failed');
      assert.equal(gone.video_url, undefined);
    }, { profiles: new ChromeProfiles(undefined, dir) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dedicated Chrome uses Muse-Chat-MCP downloadMedia for a new blob even after chat times out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-muse-driver-'));
  const blob = 'blob:https://muse.ai/7a2afdac-fe49-4cd8-99da-df7abf8e09f5';
  const previousBlob = 'blob:https://muse.ai/163548a5-073f-47f4-ab1b-0765a8b89292';
  const driver = new FakeBrowser();
  let sent = false;
  let reads = 0;
  driver.readChat = async () => ({
    count: sent ? 2 : 1,
    messages: [
      { role: 'assistant', media: [previousBlob] },
      ...(sent ? [{ role: 'assistant', media: ++reads > 1 ? [blob] : [] }] : []),
    ],
    threadUrl: driver.threadUrl,
  });
  driver.chat = async () => {
    sent = true;
    return { reply: '', timedOut: true, threadUrl: driver.threadUrl };
  };
  driver.downloadMedia = async (urls, staging) => {
    assert.deepEqual(urls, [blob]);
    const file = join(staging, 'clip.mp4');
    const video = Buffer.alloc(1200, 88);
    video.write('ftyp', 4);
    writeFileSync(file, video);
    return { saved: [{ file }] };
  };
  try {
    await withGateway(driver, async request => {
      const task = await (await request('/v1/videos', { prompt: 'A fresh video.' })).json();
      const result = await waitTask(request, '/v1/videos/' + task.id);
      assert.equal(result.status, 'completed');
      const media = await request(result.video_url);
      assert.equal(media.status, 200);
      assert.equal(media.headers.get('content-length'), '1200');
      assert.equal(Buffer.from(await media.arrayBuffer()).toString('ascii', 4, 8), 'ftyp');
    }, { profiles: new ChromeProfiles(undefined, dir) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Pool: several paired Chrome profiles work in parallel ─────────────────────
const POOL_TABS = ['a1e5c195-4465-45b4-a739-085d55d73576', 'b2e5c195-4465-45b4-a739-085d55d73576'];

async function pairProfiles(request, base, count = 2) {
  const call = (path, method, data, token) => fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const accounts = [];
  for (let index = 0; index < count; index++) {
    const { code } = await (await request('/admin/chrome-profiles/pair', {})).json();
    const { id, token } = await (await call('/extension/pair', 'POST', { code, name: 'Profile ' + (index + 1) })).json();
    accounts.push({ id, token, tab: POOL_TABS[index] ?? randomUUID() });
  }
  const poll = account => call('/extension/poll', 'POST', { tab: account.tab, ready: true, protocol: 2 }, account.token);
  const nextCommand = async (account, attempts = 100) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const { command } = await (await poll(account)).json();
      if (command) return command;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return null;
  };
  const finish = (account, command, media) => call('/extension/result', 'POST', { id: command.id, tab: account.tab, media: [media] }, account.token);
  for (const account of accounts) await poll(account);
  return { accounts, poll, nextCommand, finish, call };
}

test('one film can use all five Chrome profiles concurrently without duplicate commands', async () => {
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, nextCommand, finish } = await pairProfiles(request, base, 5);
    const jobs = await Promise.all(accounts.map(async (_, index) =>
      (await request('/v1/videos', { prompt: 'Test shot ' + index, affinity: 'one_film' })).json()));
    const commands = await Promise.all(accounts.map(account => nextCommand(account)));
    assert.equal((await (await request('/admin/accounts')).json()).stats.busy, 5);
    assert.equal(new Set(commands.map(command => command.id)).size, 5);
    await Promise.all(accounts.map((account, i) =>
      finish(account, commands[i], 'https://muse.ai/files/pool/shot' + i + '.mp4')));
    for (const job of jobs) assert.equal((await waitTask(request, '/v1/videos/' + job.id)).status, 'completed');
  });
});

test('pool mode runs one request per ready profile at once and queues the rest', async () => {
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, nextCommand, finish } = await pairProfiles(request, base);
    const list = await (await request('/admin/chrome-profiles')).json();
    assert.equal(list.pool, true);
    const health = await (await request('/admin/accounts')).json();
    assert.equal(health.pool, true);
    assert.equal(health.ready, true);
    assert.equal(health.accounts.length, 2);

    const jobs = [];
    for (let index = 0; index < 3; index++) {
      const created = await request('/v1/images/tasks', { prompt: 'Photo ' + index, affinity: 'film_a' });
      assert.equal(created.status, 202);
      jobs.push(await created.json());
    }
    const first = await nextCommand(accounts[0]);
    const second = await nextCommand(accounts[1]);
    assert.ok(first && second, 'both browsers receive work at the same time');
    assert.notEqual(first.id, second.id);
    const busy = await (await request('/admin/accounts')).json();
    assert.equal(busy.stats.busy, 2);
    const waiting = await (await request('/v1/images/tasks/' + jobs[2].id)).json();
    assert.equal(waiting.status, 'queued');

    await finish(accounts[0], first, 'https://muse.ai/files/pool/one.png');
    const third = await nextCommand(accounts[0]);
    assert.ok(third, 'the freed browser takes the queued request');
    await finish(accounts[1], second, 'https://muse.ai/files/pool/two.png');
    await finish(accounts[0], third, 'https://muse.ai/files/pool/three.png');
    for (const job of jobs) assert.equal((await waitTask(request, '/v1/images/tasks/' + job.id)).status, 'completed');
  });
});

test('a film keeps its browser while that browser is idle', async () => {
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, nextCommand, finish } = await pairProfiles(request, base);
    const owner = { id: null };
    for (const film of ['film_a', 'film_b', 'film_a']) {
      const job = await (await request('/v1/images/tasks', { prompt: 'Frame of ' + film, affinity: film })).json();
      const commands = await Promise.all(accounts.map(async account => [account, await nextCommand(account, 25)]));
      const [account, command] = commands.find(([, item]) => item);
      await finish(account, command, 'https://muse.ai/files/pool/' + film + '.png');
      await waitTask(request, '/v1/images/tasks/' + job.id);
      if (film === 'film_a' && !owner.id) owner.id = account.id;
      else if (film === 'film_a') assert.equal(account.id, owner.id);
      else assert.notEqual(account.id, owner.id, 'another film starts on the least recently used browser');
    }
  });
});

test('the pool can be switched off and falls back to the selected profile only', async () => {
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, poll, nextCommand, finish, call } = await pairProfiles(request, base);
    assert.equal((await call('/admin/chrome-profiles/pool', 'PUT', { enabled: 'yes' }, 'fixture-key')).status, 422);
    const off = await (await call('/admin/chrome-profiles/pool', 'PUT', { enabled: false }, 'fixture-key')).json();
    assert.equal(off.pool, false);
    assert.equal((await (await request('/admin/accounts')).json()).pool, undefined);

    const jobs = [];
    for (let index = 0; index < 2; index++) jobs.push(await (await request('/v1/images/tasks', { prompt: 'Solo ' + index })).json());
    const selected = accounts.find(account => account.id === off.selected);
    const other = accounts.find(account => account !== selected);
    const command = await nextCommand(selected);
    assert.ok(command);
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal((await (await poll(other)).json()).command, null);
    }
    await finish(selected, command, 'https://muse.ai/files/pool/solo-1.png');
    const following = await nextCommand(selected);
    await finish(selected, following, 'https://muse.ai/files/pool/solo-2.png');
    for (const job of jobs) assert.equal((await waitTask(request, '/v1/images/tasks/' + job.id)).status, 'completed');
  });
});

test('pool mode answers 503 right away when no paired profile is ready', async () => {
  await withGateway(new FakeBrowser(), async (request, base) => {
    const call = (path, method, data) => fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    for (let index = 0; index < 2; index++) {
      const { code } = await (await request('/admin/chrome-profiles/pair', {})).json();
      assert.equal((await call('/extension/pair', 'POST', { code, name: 'Offline ' + index })).status, 201);
    }
    assert.equal((await (await request('/admin/chrome-profiles')).json()).pool, true);
    const health = await (await request('/admin/accounts')).json();
    assert.equal(health.ready, false);
    assert.equal((await request('/v1/images/tasks', { prompt: 'No browser.' })).status, 503);
    assert.equal((await request('/v1/chat/completions', { messages: [{ role: 'user', content: 'Hi' }] })).status, 503);
  });
});


test('cold start waits for one heartbeat and deduplicates launches', async () => {
  const profiles = new ChromeProfiles();
  let starts = 0;
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, nextCommand, finish } = await pairProfiles(request, base);
    profiles.online.clear();
    const jobs = await Promise.all(['one', 'two'].map(async prompt => {
      const r = await request('/v1/videos', { prompt });
      assert.equal(r.status, 202);
      return (await r.json()).id;
    }));
    assert.equal(starts, 1);
    for (const id of jobs) {
      const command = await nextCommand(accounts[0]);
      assert.equal(command.id, id);
      await finish(accounts[0], command, 'https://muse.ai/files/pool/test.mp4');
      assert.equal((await waitTask(request, '/v1/videos/' + id)).status, 'completed');
    }
  }, { profiles, openWorkers: () => { starts++; }, wakeWaitMs: 2000 });
});

test('restart retains queued id and payload, never resubmits dispatched jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-queued-'));
  const file = join(dir, 'profiles.json');
  let accounts, queued, uncertain;
  await withGateway(new FakeBrowser(), async (request, base) => {
    ({ accounts } = await pairProfiles(request, base));
    uncertain = (await (await request('/v1/videos', {prompt:'already dispatched'})).json()).id;
    await request('/v1/videos', {prompt:'second worker'});
    queued = (await (await request('/v1/videos', {prompt:'still waiting'})).json()).id;
    const records = JSON.parse(readFileSync(join(dir,'browser-submissions.json')));
    assert.equal(records.find(job => job.id === queued).status, 'queued');
    assert.ok(records.find(job => job.id === uncertain).dispatchedAt);
  }, { profiles: new ChromeProfiles(file) });
  const profiles = new ChromeProfiles(file);
  await withGateway(new FakeBrowser(), async request => {
    const [a] = accounts;
    const heartbeat = {tab:a.tab,protocol:2,ready:true,resumeCapable:true};
    assert.equal((await (await request('/v1/videos/'+uncertain)).json()).status,'failed');
    profiles.poll(a.id, heartbeat);
    await new Promise(resolve => setImmediate(resolve));
    const {command} = profiles.poll(a.id, heartbeat);
    assert.equal(command.id, queued);
    assert.match(command.prompt,/still waiting/);
    assert.throws(() => readFileSync(join(dir, queued+'.queued.json')), {code:'ENOENT'});
    await profiles.finish(a.id, {id:queued, tab:a.tab,media:['https://muse.ai/files/queued.mp4']});
    assert.equal((await waitTask(request, '/v1/videos/'+queued)).status,'completed');
    assert.equal(profiles.poll(a.id,heartbeat).command,null);
  }, {profiles,openWorkers:()=>{},wakeWaitMs:1500});
});

test('four returning profiles drain the backlog before the first busy profile completes', async () => {
  const profiles = new ChromeProfiles();
  await withGateway(new FakeBrowser(), async (request, base) => {
    const {accounts,call,finish} = await pairProfiles(request,base,5);
    const tick = async (a,ready=true) => (await (await call('/extension/poll','POST',{
      tab:a.tab,ready,protocol:2,resumeCapable:true,extensionVersion:'1.5.32',
    },a.token)).json()).command;
    for (const a of accounts.slice(1)) await tick(a,false);
    const jobs = [];
    for (let i=0;i<5;i++) jobs.push(await (await request('/v1/videos',{prompt:'Shot '+i})).json());
    const commands = [await tick(accounts[0])];
    assert.equal(profiles.pending.size,1);
    for (const a of accounts.slice(1)) {
      await tick(a);
      commands.push(await tick(a));
      assert.equal(await tick(a),null);
    }
    assert.equal(profiles.pending.size,5);
    assert.deepEqual(new Set(commands.map(c=>c.id)),new Set(jobs.map(j=>j.id)));
    await Promise.all(commands.map((c,i)=>finish(accounts[i],c,'https://muse.ai/files/test/'+i+'.mp4')));
    for (const j of jobs) assert.equal((await waitTask(request,'/v1/videos/'+j.id)).status,'completed');
    const stats = await (await request('/admin/chrome-profiles')).json();
    assert.equal(stats.queued,0);
    assert.ok(stats.profiles.every(p=>p.media_stats.completed===1 && p.media_stats.failed===0));
    assert.ok(stats.profiles.every(p=>p.last_delivery.video.ok && p.last_delivery.video.finished_ms > 0));
  },{profiles});
});

test('a missing cached MP4 is collected from its original turn only, without another send', async t => {
  const dir = mkdtempSync(join(tmpdir(),'studio-collect-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const profiles=new ChromeProfiles(join(dir,'profiles.json'),dir);
  await withGateway(new FakeBrowser(),async (request,base)=>{
    const {accounts:[a],call}=await pairProfiles(request,base,1);
    const send=async (path,data)=>(await call('/extension/'+path,'POST',{...data,tab:a.tab},a.token)).json();
    const tick=async()=> (await send('poll',{ready:true,protocol:2,resumeCapable:true,extensionVersion:'1.5.32'})).command;
    const {id}=await (await request('/v1/videos',{prompt:'First send only'})).json();
    assert.equal((await tick()).id,id);
    const thread='https://muse.ai/chat/qa';
    await send('begin',{id,thread});
    const blob=Buffer.alloc(400);
    blob.write('ftyp',4);
    const upload=async()=>{
      await send('media-chunk',{id,offset:0,data:blob.toString('base64')});
      await send('result',{id,mediaUploaded:true});
      const state=await waitTask(request,'/v1/videos/'+id);
      assert.equal(state.status,'completed');
      const local=join(dir,state.url.split('/').at(-1));
      rmSync(local);
      const restored=await (await request('/v1/videos/'+id)).json();
      assert.equal(restored.status,'completed');
      assert.deepEqual(readFileSync(local),blob);
      assert.equal(await tick(),null);
      rmSync(local+'.hold');
      rmSync(local);
    };
    await upload();
    const current=async()=> (await request('/v1/videos/'+id)).json();
    profiles.missingTurnUntil.set(a.id,Date.now()+30000);
    const waiting=await current();
    assert.equal(waiting.status,'in_progress');
    assert.equal(waiting.url,undefined);
    assert.match(waiting.message,/đúng profile/);
    profiles.missingTurnUntil.delete(a.id);
    assert.equal((await current()).status,'in_progress');
    const observation=await tick();
    assert.equal(observation.id,id);
    assert.equal(observation.resumeThread,thread);
    assert.equal(observation.prompt,'');
    assert.equal(observation.files,undefined);
    await upload();
    assert.equal((await current()).error_code,'media_unavailable');
    assert.equal(await tick(),null);
  },{profiles});
});

test('a damaged task journal recovers the exact submission id from the mirror', async t => {
  const dir = mkdtempSync(join(tmpdir(),'studio-mirror-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'profiles.json'), journal = join(dir,'browser-submissions.json');
  const post = {method:'POST',headers:{Authorization:'Bearer fixture-key','Idempotency-Key':'f'.repeat(32)},
    body:JSON.stringify({prompt:'Original'})};
  let id;
  await withGateway(new FakeBrowser(),async(request,base)=>{
    const {accounts,nextCommand,finish}=await pairProfiles(request,base);
    ({id}=await (await fetch(base+'/v1/videos',post)).json());
    await finish(accounts[0],await nextCommand(accounts[0]),'https://muse.ai/files/test/one.mp4');
    await waitTask(request,'/v1/videos/'+id);
  },{profiles:new ChromeProfiles(file)});
  for (const broken of ['[{', '{}', '[null]', '[{"id":"bad"}]']) {
    writeFileSync(journal,broken);
    const profiles=new ChromeProfiles(file);
    await withGateway(new FakeBrowser(),async(request,base)=>{
      assert.equal((await (await fetch(base+'/v1/videos',post)).json()).id,id);
      assert.equal((await (await request('/v1/videos/'+id)).json()).status,'completed');
      assert.equal(profiles.pending.size,0);
    },{profiles});
  }
  assert.equal(readdirSync(dir).filter(name=>name.includes('.corrupt-')).length,4);
  writeFileSync(journal,'[');
  writeFileSync(journal+'.bak','null');
  await withGateway(new FakeBrowser(),async request=>{
    assert.equal((await request('/v1/videos/'+id)).status,404);
  },{profiles:new ChromeProfiles(file)});
  assert.equal(readdirSync(dir).filter(name=>name.includes('.corrupt-')).length,6);
});

test('media cache prefers delivered clips and never evicts an active reader', async t => {
  const dir = mkdtempSync(join(tmpdir(),'studio-cache-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cache = new BrowserMediaFiles(dir,200);
  const [pending,downloaded,active,latest] = Array.from({length:4},()=>randomUUID()+'.mp4');
  for(const name of [pending,downloaded,active,latest]) writeFileSync(join(dir,name),Buffer.alloc(100));
  cache.delivered.add(downloaded);
  cache.readers.set(active,1);
  await cache.prune(latest);
  assert.equal(cache.lookup(downloaded),null);
  assert.ok(cache.lookup(active) && cache.lookup(pending) && cache.lookup(latest));
});

test('orphan reserve expires, is not directly readable and cannot bypass size limits', async t => {
  const dir=mkdtempSync(join(tmpdir(),'studio-reserve-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cache=new BrowserMediaFiles(dir,120);
  const old=randomUUID()+'.mp4',current=randomUUID()+'.mp4';
  writeFileSync(join(dir,old+'.hold'),Buffer.alloc(100));
  assert.equal(cache.lookup(old+'.hold'),null);
  const expired = new Date(Date.now()-MEDIA_TTL-2000);
  utimesSync(join(dir,old+'.hold'),expired,expired);
  assert.equal(cache.lookup(old),null);
  await cache.prune(current);
  assert.equal(readdirSync(dir).length,0);
  writeFileSync(join(dir,old+'.hold'),Buffer.alloc(100));
  writeFileSync(join(dir,current),Buffer.alloc(100));
  await cache.prune(current);
  assert.deepEqual(readdirSync(dir),[current]);
});

test('supervision requires repeated refusals and backs off between failed starts', async () => {
  let missing=true, starts=0;
  const check=recoveryGuard(()=>starts++,async()=>missing);
  for (const now of [0,5000]) await check(8001,now);
  missing=false;
  await check(8001,10000);
  missing=true;
  await check(8001,15000);
  assert.equal(starts,0);
  for(const now of [20000,25000,30000,35000,40000]) await check(8001,now);
  assert.equal(starts,1);
  await check(8001,55000);
  assert.equal(starts,2);
});

test('watcher relaunches a real stopped loopback service without touching Chrome', async t => {
  const dir=mkdtempSync(join(tmpdir(),'studio-watch-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const entry=join(dir,'fixture.cjs');
  writeFileSync(entry,`const http=require('http');
    const s=http.createServer((req,res)=>{res.setHeader('Connection','close');res.end('ok');s.close();});
    s.listen(Number(process.argv[2]),'127.0.0.1',()=>require('fs').writeFileSync('port',String(s.address().port)));
    setTimeout(()=>s.close(),10000).unref();`);
  const launch=port=>{
    const service=launchService(process.execPath,[entry,String(port)],dir,join(dir,'test.log'));
    // The supervisor intentionally unrefs its long-lived workers. This test
    // owns a short-lived fixture and must keep Node alive until its exit.
    service.ref();
    return service;
  };
  let child=launch(0), port, exited=once(child,'exit');
  for(let i=0;i<150&&!port;i++) {
    await new Promise(resolve=>setTimeout(resolve,20));
    try {port=Number(readFileSync(join(dir,'port'),'utf8'));} catch {}
  }
  assert.ok(port);
  assert.equal(await listenerMissing(port),false);
  const get=async()=>assert.equal(await (await fetch('http://127.0.0.1:'+port)).text(),'ok');
  await get();
  await exited;
  const check=recoveryGuard(()=>{child=launch(port);exited=once(child,'exit');});
  for(let i=0;i<3;i++) await check(port);
  for(let i=0;i<150 && await listenerMissing(port);i++) await new Promise(resolve=>setTimeout(resolve,20));
  await get();
  await exited;
});

test('only Muse work should wake offline profiles', () => {
  const pool = {pool:true,profiles:[{online:false}]};
  for (const action of ['compose','speech','narrated','emphasis','export']) {
    assert.equal(recoveryNeeded(pool, [{status:'running',guided:true,operation:{action}}]),false);
  }
  assert.equal(recoveryNeeded(pool,[{status:'running',guided:true,operation:{action:'image'}}]),true);
  const production = options => recoveryNeeded(pool, [{status:'running',guided:true,operation:{action:'production',options}}]);
  assert.equal(production({mode:'produce'}),true);
  assert.equal(production({mode:'audit',motion_check:true}),true);
  assert.equal(production({mode:'audit',motion_check:false}),false);
});

test('hung online profiles receive wake_reload on request and recover without 503', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, {
    notReadyRecoverMs: 5000,
    recoverCooldownMs: 5000,
    wakeWindowMs: 5000,
  });
  await withGateway(new FakeBrowser(), async (request, base) => {
    const call = (path, method, data, token) => fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const pairOne = async (name, tab) => {
      const { code } = await (await request('/admin/chrome-profiles/pair', {})).json();
      const { id, token } = await (await call('/extension/pair', 'POST', { code, name })).json();
      return { id, token, tab };
    };
    const p1 = await pairOne('Hung 1', 'c1e5c195-4465-45b4-a739-085d55d73576');
    const p2 = await pairOne('Hung 2', 'd2e5c195-4465-45b4-a739-085d55d73576');

    const firstPoll = await (await call('/extension/poll', 'POST', { tab: p1.tab, ready: false, protocol: 2 }, p1.token)).json();
    assert.equal(firstPoll.recover, undefined);
    await call('/extension/poll', 'POST', { tab: p2.tab, ready: false, protocol: 2 }, p2.token);

    const chatPromise = request('/v1/chat/completions', { messages: [{ role: 'user', content: 'Wake up!' }] });
    await new Promise(resolve => setTimeout(resolve, 25));

    const wakePoll1 = await (await call('/extension/poll', 'POST', { tab: p1.tab, ready: false, protocol: 2 }, p1.token)).json();
    assert.equal(wakePoll1.recover, 'wake_reload');
    const cooldownPoll1 = await (await call('/extension/poll', 'POST', { tab: p1.tab, ready: false, protocol: 2 }, p1.token)).json();
    assert.equal(cooldownPoll1.recover, undefined, 'cooldown prevents reload spam');

    await call('/extension/poll', 'POST', { tab: p1.tab, ready: true, protocol: 2 }, p1.token);
    let command = null;
    for (let i = 0; i < 40 && !command; i++) {
      command = (await (await call('/extension/poll', 'POST', { tab: p1.tab, ready: true, protocol: 2 }, p1.token)).json()).command;
      if (!command) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(command, 'recovered profile receives queued chat command');
    await call('/extension/result', 'POST', { id: command.id, tab: p1.tab, reply: '{"ok": true}' }, p1.token);

    const chatRes = await chatPromise;
    assert.equal(chatRes.status, 200);
    assert.equal((await chatRes.json()).choices[0].message.content, '{"ok": true}');
  }, { profiles, wakeWaitMs: 3000 });
});

test('partial pool serves immediately on ready profile and proactively wakes hung profile', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, {
    notReadyRecoverMs: 5000,
    recoverCooldownMs: 5000,
    wakeWindowMs: 5000,
  });
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, call, finish } = await pairProfiles(request, base, 2);
    await call('/extension/poll', 'POST', { tab: accounts[1].tab, ready: false, protocol: 2 }, accounts[1].token);

    const created = await request('/v1/images/tasks', { prompt: 'Partial pool shot' });
    assert.equal(created.status, 202);
    const task = await created.json();

    const hungPoll = await (await call('/extension/poll', 'POST', { tab: accounts[1].tab, ready: false, protocol: 2 }, accounts[1].token)).json();
    assert.equal(hungPoll.recover, 'wake_reload');

    const wakeResp = await request('/admin/chrome-profiles/wake', {});
    assert.equal(wakeResp.status, 200);
    assert.equal((await wakeResp.json()).woke, true);

    const readyCmd = (await (await call('/extension/poll', 'POST', { tab: accounts[0].tab, ready: true, protocol: 2 }, accounts[0].token)).json()).command;
    assert.ok(readyCmd);
    await finish(accounts[0], readyCmd, 'https://muse.ai/files/pool/partial.png');
    assert.equal((await waitTask(request, '/v1/images/tasks/' + task.id)).status, 'completed');
  }, { profiles });
});

test('stale leased job aborts cleanly after staleLeaseMs and triggers recovery wake', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, {
    notReadyRecoverMs: 10,
    recoverCooldownMs: 10,
    wakeWindowMs: 5000,
    staleLeaseMs: 90,
  });
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, nextCommand, call } = await pairProfiles(request, base, 2);
    const created = await request('/v1/images/tasks', { prompt: 'Freeze mid-job', affinity: 'freeze' });
    assert.equal(created.status, 202);
    const task = await created.json();

    const cmds = await Promise.all(accounts.map(a => nextCommand(a, 15)));
    const idx = cmds.findIndex(Boolean);
    assert.notEqual(idx, -1);
    const stalled = accounts[idx];

    const finalTask = await waitTask(request, '/v1/images/tasks/' + task.id);
    assert.equal(finalTask.status, 'failed');
    assert.match(finalTask.error, /Tab Muse bị treo hoặc mất kết nối/);

    const wakeCheck = await (await call('/extension/poll', 'POST', { tab: stalled.tab, ready: false, protocol: 2 }, stalled.token)).json();
    assert.equal(wakeCheck.recover, 'wake_reload');
  }, { profiles });
});

test('async submit queues when all online profiles are hung and runs once a tab wakes ready', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, {
    notReadyRecoverMs: 5000,
    recoverCooldownMs: 5000,
    wakeWindowMs: 5000,
  });
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, call, finish } = await pairProfiles(request, base, 2);
    for (const acc of accounts) {
      await call('/extension/poll', 'POST', { tab: acc.tab, ready: false, protocol: 2 }, acc.token);
    }
    const created = await request('/v1/videos', { prompt: 'Recovering async clip' });
    assert.equal(created.status, 202);
    const task = await created.json();
    assert.equal(task.status, 'queued');

    const recoverPoll = await (await call('/extension/poll', 'POST', { tab: accounts[0].tab, ready: false, protocol: 2 }, accounts[0].token)).json();
    assert.equal(recoverPoll.recover, 'wake_reload');

    await call('/extension/poll', 'POST', { tab: accounts[0].tab, ready: true, protocol: 2 }, accounts[0].token);
    let command = null;
    for (let i = 0; i < 40 && !command; i++) {
      command = (await (await call('/extension/poll', 'POST', { tab: accounts[0].tab, ready: true, protocol: 2 }, accounts[0].token)).json()).command;
      if (!command) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(command, 'recovered tab receives queued async video job');
    await finish(accounts[0], command, 'https://muse.ai/files/pool/recovered.mp4');
    assert.equal((await waitTask(request, '/v1/videos/' + task.id)).status, 'completed');
  }, { profiles, wakeWaitMs: 3000 });
});

test('a single continuously responsive page stays open, but a stale heartbeat needs refresh', async () => {
  const profiles = new ChromeProfiles();
  const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Worker' });
  const poll = { tab: randomUUID(), ready: true, protocol: 2, mainChat: true, availability: 'ready',
    resumeCapable: true, refreshBeforeSend: true, blocked: false, museTabs: 1 };
  profiles.poll(id, poll);
  profiles.online.get(id).steadySince -= 21000;
  const done = profiles.profileDriver(id).run('Once', [], 3000);
  const { command } = profiles.poll(id, poll);
  assert.equal(command.prompt,'Once');
  await profiles.finish(id, {id:command.id, tab:poll.tab, reply:'OK'});
  await done;
  profiles.online.get(id).seen -= 16000;
  profiles.poll(id,poll);
  const next = profiles.profileDriver(id).run('Next', [], 3000);
  assert.equal(profiles.poll(id,poll).recover,'wake_reload');
  const fresh = {...poll, tab:randomUUID(), refreshBeforeSend:false};
  const result = profiles.poll(id,fresh);
  await profiles.finish(id,{id:result.command.id,tab:fresh.tab,reply:'OK'});
  await next;
  profiles.close();
});

test('an idle missing composer gets a longer hydration window after a same-tab repair', () => {
  const profiles = new ChromeProfiles();
  const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Worker' });
  const poll = {tab:randomUUID(), ready:false, protocol:2, availability:'composer_missing', blocked:false};
  profiles.poll(id,poll);
  profiles.notReadySince.set(id,Date.now()-30000);
  assert.equal(profiles.poll(id,poll).recover,'wake_reload');
  profiles.lastRecoverSent.set(id,Date.now()-27000);
  assert.equal(profiles.poll(id,{...poll,tab:randomUUID()}).recover,undefined);
  profiles.lastRecoverSent.set(id,Date.now()-80000);
  assert.equal(profiles.poll(id,poll).recover,'wake_reload');
  profiles.close();
});

test('a cold idle composer refreshes on demand before leasing a new send exactly once', async () => {
  const profiles = new ChromeProfiles();
  const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Worker' });
  const cold = { tab: randomUUID(), ready: true, protocol: 2, mainChat: true, availability: 'ready',
    resumeCapable: true, refreshBeforeSend: true, blocked: false };
  assert.deepEqual(profiles.poll(id, cold), {command: null});
  const complete = profiles.profileDriver(id).run('A title', [], 3000);
  assert.deepEqual(profiles.poll(id, cold), {command: null, hold: true, recover: 'wake_reload'});
  assert.deepEqual(profiles.poll(id, cold), {command: null, hold: true});
  assert.equal(profiles.pending.get(id).leasedTo, null);
  const fresh = {...cold, tab: randomUUID(), refreshBeforeSend: false};
  const { command } = profiles.poll(id, fresh);
  assert.equal(command.prompt, 'A title');
  profiles.begin(id, {id: command.id, tab: fresh.tab, thread: 'https://muse.ai/'});
  assert.deepEqual(profiles.poll(id, {...fresh, activeId: command.id, refreshBeforeSend: true}), {command: null});
  await profiles.finish(id, {id: command.id, tab: fresh.tab, reply: 'Done'});
  assert.equal((await complete).reply, 'Done');
  profiles.close();
});

test('a restored reply can be examined once without a composer, never send or probe a protected tab', async () => {
  const profiles=new ChromeProfiles();
  const {id}=profiles.pair({code:profiles.issueCode().code,name:'A'});
  profiles.pair({code:profiles.issueCode().code,name:'B'});
  profiles.selectPool(true);
  const tab=randomUUID(), thread='https://muse.ai/';
  const empty={tab,ready:false,blocked:false,protocol:2,mainChat:true,resumeCapable:true,
    extensionVersion:'1.5.36',availability:'composer_missing'};
  const p=profiles.profileDriver(id).run('not for replay',[],120000,'video',{thread,replySeen:true});
  const poll=extra=>profiles.poll(id,{...empty,...extra}).command;
  assert.equal(poll(),null);
  profiles.online.get(id).missingSince-=14000;
  assert.equal(profiles.claimComposerRecovery(id),true);
  assert.equal(poll(),null);
  for (const extra of [{blocked:true},{needsApproval:true},{availability:'draft'},{availability:'login_required'}]) {
    profiles.online.get(id).missingSince=Date.now()-35000;
    assert.equal(poll(extra),null);
  }
  poll();
  profiles.online.get(id).missingSince-=35000;
  const job=profiles.pending.get(id);
  job.replySeen=false;
  assert.equal(poll(),null);
  job.replySeen=true;
  const read=poll();
  assert.equal(read.resumeThread,thread);
  assert.equal(read.prompt,'');
  assert.equal(read.files,undefined);
  await profiles.finish(id,{id:read.id,tab,observeAgain:true});
  poll();
  profiles.online.get(id).missingSince-=35000;
  assert.equal(poll(),null);
  const replacement=randomUUID();
  assert.equal(poll({tab:replacement,ready:true,availability:'ready'}).id,read.id);
  await profiles.finish(id,{id:read.id,tab:replacement,media:['https://muse.ai/files/returned.mp4']});
  await p;
  profiles.close();
});

test('a missing composer cannot starve a bounded history scan or resend a video', async () => {
  const profiles = new ChromeProfiles();
  const {id} = profiles.pair({code:profiles.issueCode().code,name:'A'});
  profiles.pair({code:profiles.issueCode().code,name:'B'});
  profiles.selectPool(true);
  profiles.selectChatMode('main');
  const tab=randomUUID(), thread='https://muse.ai/';
  const base={tab,ready:true,blocked:false,protocol:2,mainChat:true,resumeCapable:true,extensionVersion:'1.5.39'};
  profiles.poll(id,base);
  const done=profiles.profileDriver(id).run('do not replay',[],180000,'video',{thread});
  const {command}=profiles.poll(id,base);
  const missing={...base,ready:false,availability:'composer_missing'};
  await profiles.finish(id,{id:command.id,tab,observeAgain:true,markerMissing:true});
  assert.equal(profiles.poll(id,missing).command,null);
  profiles.online.get(id).missingSince-=14000;
  assert.equal(profiles.claimComposerRecovery(id),true);
  const job=profiles.pending.get(id);
  job.repairRequestedAt-=26000;
  assert.deepEqual(profiles.poll(id,{watchdog:true}),{command:null,hold:true});
  profiles.online.get(id).missingSince-=21000;
  const read=profiles.poll(id,missing).command;
  assert.equal(read.id,command.id);
  assert.equal(read.resumeThread,thread);
  assert.equal(read.prompt,'');
  assert.equal(read.files,undefined);
  await profiles.finish(id,{id:read.id,tab,observeAgain:true});
  profiles.poll(id,missing);
  profiles.online.get(id).missingSince-=35000;
  assert.equal(profiles.poll(id,missing).command,null);
  const result=profiles.poll(id,base).command;
  await profiles.finish(id,{id:result.id,tab,media:['https://muse.ai/files/result.mp4']});
  await done;
  profiles.close();
});

test('a frozen preview on a restored turn gets one read-only refresh and preserves its deadline', async () => {
  const profiles = new ChromeProfiles();
  const {id}=profiles.pair({code:profiles.issueCode().code,name:'one'});
  const thread='https://muse.ai/', tab=randomUUID(), deadlineAt=Date.now()+180000;
  const ready={tab,ready:true,protocol:2,mainChat:true,resumeCapable:true,extensionVersion:'1.5.36'};
  profiles.poll(id,ready);
  const pending=profiles.profileDriver(id).run('',[],180000,'video',{thread,deadlineAt,replySeen:true});
  const {command}=profiles.poll(id,ready);
  const job=profiles.pending.get(id);
  const active={...ready,activeThread:thread,activeId:command.id,turnEvidence:'reply',
    stage:'Đang kiểm tra kết quả video (thẻ=video, nguồn=0, player=0, iframe=0, link=0, wrap=wrapper/ready/poster, v=shown/out/src/0/0/NaN)'};
  for (const guarded of [{needsApproval:true},{stage:'Muse đang tạo video'},{activeThread:undefined}]) {
    profiles.poll(id,active);
    job.posterSince-=61000;
    assert.equal(profiles.poll(id,{...active,...guarded}).recover,undefined);
  }
  profiles.poll(id,active);
  job.posterSince-=61000;
  job.mediaSize=123;
  assert.equal(profiles.poll(id,active).recover,undefined);
  job.mediaSize=0;
  profiles.poll(id,active);
  job.posterSince-=61000;
  assert.equal(profiles.poll(id,active).recover,'wake_reload');
  const replacement=randomUUID();
  const read=profiles.poll(id,{...ready,tab:replacement}).command;
  assert.equal(read.id,command.id);
  assert.equal(read.resumeThread,thread);
  assert.equal(read.prompt,'');
  assert.equal(job.deadlineAt,deadlineAt);
  profiles.lastRecoverSent.clear();
  job.posterSince-=62000;
  assert.equal(profiles.poll(id,{...active,tab:replacement}).recover,undefined);
  await profiles.finish(id,{id:read.id,tab:replacement,media:['https://muse.ai/files/final.mp4']});
  await pending;
  profiles.close();
});

test('a cold tab with a draft or approval never gets a refresh or lease', async () => {
  const profiles = new ChromeProfiles();
  const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Worker' });
  const ready = {tab: randomUUID(), ready: true, protocol: 2, mainChat: true, resumeCapable: true};
  profiles.poll(id, ready);
  const complete = profiles.profileDriver(id).run('A title', [], 3000);
  for (const availability of ['draft', 'approval_required']) {
    assert.deepEqual(profiles.poll(id, {...ready, ready:false, blocked:true, availability,
      needsApproval: availability === 'approval_required', refreshBeforeSend:true}), {command:null});
  }
  const {command} = profiles.poll(id, ready);
  await profiles.finish(id, {id: command.id, tab: ready.tab, reply: 'Done'});
  await complete;
  profiles.close();
});

test('a stale document stays quarantined until the replacement document polls ready', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, { staleLeaseMs: 80 });
  const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Worker' });
  const tab = randomUUID();
  const ready = { tab, ready: true, protocol: 2, mainChat: true };
  profiles.poll(id, ready);
  const complete = profiles.profileDriver(id).run('A clip', [], 3000, 'video');
  const { command } = profiles.poll(id, ready);
  assert.ok(command);
  assert.deepEqual(profiles.poll(id, { watchdog: true }), { command: null, hold: true });
  const result = await complete;
  assert.match(result.error, /Tab Muse bị treo/);
  assert.equal(result.retryable, false, 'a command already dispatched is never replayed');
  assert.equal(profiles.readiness(id).ready, false);
  assert.equal(profiles.poll(id, ready).recover, 'wake_reload');
  assert.equal(profiles.readiness(id).recovering, true);
  profiles.poll(id, { ...ready, tab: randomUUID() });
  assert.equal(profiles.readiness(id).ready, true);
  profiles.close();
});

test('recovery opens only paired offline workers while production is active', () => {
  const cache = { 'Profile 13': { name: 'a' }, 'Profile 29': { name: '1232' } };
  const pool = { pool: true, profiles: [{ name: '1232', online: false }] };
  assert.equal(recoveryNeeded(pool, []), false);
  assert.equal(recoveryNeeded(pool, [{ status: 'running', operation: { action: 'export' } }]), false);
  assert.equal(recoveryNeeded(pool, [{ status: 'running', operation: { action: 'clip' } }]), true);
  pool.profiles[0].busy = true;
  assert.equal(recoveryNeeded(pool, []), true);
  assert.deepEqual(missingWorkers(cache, pool.profiles, true), ['29']);
  assert.deepEqual(missingWorkers(cache, [], true), []);
  pool.profiles[0].online = true;
  assert.equal(recoveryNeeded(pool, []), false);
  assert.deepEqual(missingWorkers(cache, pool.profiles, true), []);
});

test('closed idle workers stop taking leases before expiring, then recover on fresh heartbeat', () => {
  const profiles = new ChromeProfiles();
  const {id} = profiles.pair({code:profiles.issueCode().code,name:'A'});
  const poll = () => profiles.poll(id,{tab:randomUUID(),ready:true,protocol:2,mainChat:true});
  poll();
  profiles.online.get(id).seen -= 17000;
  assert.equal(profiles.readiness(id).online,true);
  assert.equal(profiles.readiness(id).ready,false);
  assert.equal(profiles.acquire(null,new Set()),null);
  profiles.online.get(id).seen -= 31000;
  assert.equal(profiles.readiness(id).online,false);
  poll();
  assert.equal(profiles.readiness(id).ready,true);
});

test('worker launcher uses the current five Chrome names and skips online or ambiguous profiles', () => {
  const cache = Object.fromEntries(['a', '1230', '1231', '1234', '1232', '1233'].map(
    (name, i) => ['Profile ' + [13, 26, 27, 28, 29, 30][i], { name }]));
  assert.deepEqual(missingWorkers(cache, []), ['28', '27', '13', '29', '30']);
  const online = ['a', '1231', '1232', '1233'].map(name => ({ name, online: true, ready: false }));
  assert.deepEqual(missingWorkers(cache, online), ['28']);
  assert.deepEqual(missingWorkers({ ...cache, 'Profile 99': { name: '1234' } }, online), []);
});

test('both Studios can open the same online pool without blank windows and launch offline profiles once', async () => {
  const profiles = new ChromeProfiles();
  let launches=0;
  await withGateway(new FakeBrowser(),async(request,base)=>{
    const path='/admin/chrome-profiles/open';
    const open=async()=>(await request(path,{launchMissing:true})).json();
    assert.equal((await request(path,{launchMissing:true})).status,409);
    const {accounts,poll}=await pairProfiles(request,base,5);
    await Promise.all(accounts.map(poll));
    assert.equal((await open()).missing,0);
    assert.equal((await open()).scheduled,5);
    assert.equal(launches,0);
    profiles.online.delete(accounts[3].id);
    assert.equal((await open()).missing,1);
    await open();
    assert.equal(launches,1);
  },{profiles,openWorkers:()=>{launches++}});
});

test('manual open is authenticated, once per profile and never reloads a draft', async () => {
  const profiles = new ChromeProfiles();
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts:[{id,tab},other] } = await pairProfiles(request,base,2);
    const path='/admin/chrome-profiles/open';
    assert.equal((await fetch(base+path,{method:'POST'})).status,401);
    assert.equal((await request(path,{restoreProfile:'unknown'})).status,404);
    assert.equal((await request(path,{restoreProfile:id})).status,202);
    const draft={tab,protocol:2,mainChat:true,blocked:true,ready:false,availability:'draft',extensionVersion:'1.5.40'};
    assert.equal(profiles.poll(other.id,{...draft,tab:other.tab}).openMuse,undefined);
    assert.equal(profiles.poll(id,{...draft,needsApproval:true}).openMuse,undefined);
    assert.equal(profiles.poll(id,{...draft,extensionVersion:'1.5.39'}).openMuse,undefined);
    assert.deepEqual(profiles.poll(id,draft),{command:null,openMuse:'restore'});
    assert.equal(profiles.readiness(id).ready,false);
    assert.equal(profiles.poll(id,draft).openMuse,undefined);
    assert.equal((await request(path,{})).status,202);
    assert.deepEqual(profiles.poll(id,draft),{command:null,openMuse:'activate'});
    profiles.openRequests.get(other.id).until=0;
    assert.equal(profiles.poll(other.id,{...draft,tab:other.tab}).openMuse,undefined);
  },{profiles});
});

test('busy worker recovery is authenticated, single-use and confined to the idle document', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, { notReadyRecoverMs: 0, recoverCooldownMs: 0 });
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts: [account] } = await pairProfiles(request, base, 1);
    const { id, tab } = account;
    const path = '/admin/chrome-profiles/recover-idle';
    const busy = { tab, protocol: 2, ready: false, blocked: true, availability: 'busy_page' };
    assert.equal((await request(path, { id })).status, 409);
    assert.equal(profiles.poll(id, busy).recover, undefined);
    assert.equal((await fetch(base + path, { method: 'POST' })).status, 401);
    assert.equal((await request(path, { id })).status, 202);
    assert.equal(profiles.poll(id, busy).recover, 'wake_reload');
    assert.equal(profiles.poll(id, busy).recover, undefined);
    profiles.requireRecovery(id, tab);
    assert.equal(profiles.poll(id, { ...busy, needsApproval: true }).recover, undefined);
    assert.equal(profiles.poll(id, busy).recover, undefined);
    profiles.requireRecovery(id, tab);
    assert.equal(profiles.poll(id, { ...busy, tab: randomUUID() }).recover, undefined);
  }, { profiles });
});

test('background recovery does not reload a tab that is waiting for approval', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, { staleLeaseMs: 80 });
  const { id } = profiles.pair({ code: profiles.issueCode().code, name: 'Worker' });
  const ready = { tab: randomUUID(), ready: true, protocol: 2 };
  profiles.poll(id, ready);
  const complete = profiles.profileDriver(id).run('A clip', [], 3000, 'video');
  assert.ok(profiles.poll(id, ready).command);
  profiles.poll(id, { ...ready, ready: false, needsApproval: true });
  assert.deepEqual(await complete, { needsApproval: true });
  profiles.requestWake();
  assert.equal(profiles.readiness(id).ready, false);
  assert.deepEqual(profiles.poll(id, { watchdog: true }), { command: null, hold: true });
  profiles.poll(id, ready);
  assert.equal(profiles.readiness(id).ready, true);
  profiles.close();
});

test('a task that no document received is reassigned to an available profile', async () => {
  const profiles = new ChromeProfiles(undefined, undefined, { staleLeaseMs: 100 });
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts, nextCommand, finish } = await pairProfiles(request, base, 2);
    const submitted = await request('/v1/videos', { prompt: 'Recover a clip before dispatch' });
    const { id } = await submitted.json();
    const command = await nextCommand(accounts[1], 40);
    assert.ok(command);
    await finish(accounts[1], command, 'https://muse.ai/files/pool/after-wake.mp4');
    assert.equal((await waitTask(request, '/v1/videos/' + id)).status, 'completed');
    assert.equal(profiles.readiness(accounts[0].id).ready, false);
  }, { profiles });
});

test('paired extension hands off a live unready tab to a usable tab in the same profile', async () => {
  const link = { port: 18787, token: 'test-token', name: 'Worker' };
  const now = Date.now();
  const session = { museTabId: 1, lastContentPollAt: now, unreadySince: now - 6000, leasedTabId: 1 };
  const event = () => ({ addListener() {} });
  let onMessage;
  const url = 'https://muse.ai/';
  const source = readFileSync(new URL('../chrome-muse-profile/background.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    AbortSignal,
    fetch: async () => ({ ok: true, json: async () => ({ command: null }) }),
    chrome: {
      storage: {
        local: { setAccessLevel: async () => {}, get: async () => ({ link }) },
        session: { get: async () => ({ ...session }), set: async fields => Object.assign(session, fields) },
      },
      tabs: { get: async id => ({ id, url }), update: async () => {}, onRemoved: event() },
      alarms: { get: async () => ({}), onAlarm: event() },
      runtime: { onStartup: event(), onInstalled: event(), getURL: path => 'chrome-extension://test/' + path,
        onMessage: { addListener: fn => { onMessage = fn; } } },
    },
  });
  const poll = () => new Promise(resolve => onMessage(
    { type: 'poll', ready: true, availability: 'ready' },
    { frameId: 0, url, tab: { id: 2 } }, resolve,
  ));
  assert.equal((await poll()).data.enabled, false, 'active lease stays on its current tab');
  session.leasedTabId = null;
  session.protectedTabId = 1;
  session.trackedAvailability = 'approval_required';
  assert.equal((await poll()).data.enabled, false, 'waiting for approval stays on its current tab');
  session.protectedTabId = null;
  assert.equal((await poll()).data.enabled, true);
  assert.equal(session.museTabId, 2);
  assert.equal(session.unreadySince, null);
});

test('open button, startup and watchdog reuse a single tab and never duplicate a pending navigation', async () => {
  const source=readFileSync(new URL('../chrome-muse-profile/background.js',import.meta.url),'utf8');
  const event={addListener(){}}, url='https://muse.ai/';
  let created=0, broken=false, tabs=[], session={};
  const ctx={AbortSignal, chrome:{
    storage:{local:{setAccessLevel:async()=>{},get:async()=>({link:{}})},
      session:{get:async()=>({...session}),set:async fields=>Object.assign(session,fields)}},
    tabs:{get:async id=>tabs.find(t=>t.id===id),update:async()=>{},onRemoved:event,
      query:async spec=>{if(broken) throw Error('query failed');return spec.url?tabs.filter(t=>t.url===url):tabs;},
      create:async()=>{created++;const t={id:created,url,status:'loading'};tabs.push(t);return t;}},
    windows:{get:async()=>null},alarms:{get:async()=>({}),onAlarm:event},
    runtime:{onMessage:event,onInstalled:event,onStartup:event}
  }};
  runInNewContext(source+';globalThis.one=singleMuseTab;globalThis.open=openMuse;globalThis.tick=watchdogTick',ctx);
  await Promise.all([ctx.tick(),ctx.open(),ctx.open(),ctx.one()]);
  assert.equal(created,1);
  session={museTabId:99};
  await ctx.open();
  assert.equal(session.museTabId,1);
  tabs=[{id:2,pendingUrl:url}];
  assert.equal((await ctx.one()).id,2);
  broken=true;
  await assert.rejects(ctx.one(),/query failed/);
  assert.equal(created,1);
});

test('manual activation preserves the tab and only targeted recovery can move a single legacy tab',async()=>{
  const source=readFileSync(new URL('../chrome-muse-profile/background.js',import.meta.url),'utf8');
  const tab={id:9,windowId:7,url:'https://muse.ai/'};
  const windows=[{id:7,tabs:[tab]},{id:8,tabs:[{id:11}]}];
  const moves=[],activations=[],event={addListener(){}};
  const ctx={chrome:{
    storage:{local:{setAccessLevel:async()=>{}}},
    windows:{getAll:async()=>windows,get:async()=>null},
    tabs:{get:async()=>tab,move:async(id,pos)=>moves.push([id,pos.windowId]),update:async(id,v)=>activations.push([id,v.active]),onRemoved:event},
    alarms:{get:async()=>({}),onAlarm:event},runtime:{onMessage:event,onInstalled:event,onStartup:event}
  }};
  runInNewContext(source+';globalThis.reveal=revealMuseTab',ctx);
  await ctx.reveal(9,false);
  assert.deepEqual(moves,[]);
  await ctx.reveal(9,true);
  assert.deepEqual(moves,[[9,8]]);
  tab.pinned=true;
  await ctx.reveal(9,true);
  assert.equal(moves.length,1);
  assert.deepEqual(activations,[[9,true],[9,true],[9,true]]);
});

test('duplicate cleanup retains drafts, active work, pinned tabs, side chats and protected tabs',async()=>{
  const source=readFileSync(new URL('../chrome-muse-profile/background.js',import.meta.url),'utf8');
  const event={addListener(){}},url='https://muse.ai/',removed=[];
  const tabs=[{active:true},{},{draft:true},{pinned:true},{url:url+'thread/22'},{},{},{audible:true},
    {active:true},{status:'loading'},{fail:true},{activeAtClose:true}].map((v,id)=>({id:id+1,url,status:'complete',...v}));
  const session={museTabId:1,leasedTabId:6,protectedTabId:7};
  const ctx={chrome:{
    storage:{local:{setAccessLevel:async()=>{}},session:{get:async()=>({...session})}},
    tabs:{get:async id=>tabs[id-1],onRemoved:event,query:async()=>tabs.filter(t=>!removed.includes(t.id)),
      remove:async id=>removed.push(id)},
    scripting:{executeScript:async({target})=>{
      const t=tabs[target.tabId-1]; if(t.fail) throw Error('navigation');
      if(t.activeAtClose)t.active=true;
      return [{result:!t.draft}];
    }},
    alarms:{get:async()=>({}),onAlarm:event},runtime:{onMessage:event,onInstalled:event,onStartup:event}
  }};
  runInNewContext(source+';globalThis.prune=pruneDuplicates;globalThis.safe=idleDuplicate',ctx);
  await ctx.prune(tabs[0],tabs);
  assert.deepEqual(removed,[2]);
  ctx.location={href:url};
  ctx.document={readyState:'complete',visibilityState:'hidden',hasFocus:()=>false,querySelector:()=>null,querySelectorAll:()=>[]};
  assert.equal(ctx.safe(),true);
  ctx.document.querySelectorAll=()=>[{value:'draft'}];
  assert.equal(ctx.safe(),false);
  ctx.document.querySelectorAll=()=>[{files:[{}]}];
  assert.equal(ctx.safe(),false);
  ctx.document.querySelectorAll=()=>[];
  ctx.document.querySelector=()=>({});
  assert.equal(ctx.safe(),false);
});

test('stalled worker briefly wakes its existing window, preserving protected work and focus',async () => {
  const source=readFileSync(new URL('../chrome-muse-profile/background.js',import.meta.url),'utf8');
  const event={addListener(){}}, calls=[];
  const tab={id:7,windowId:2,active:true,url:'https://muse.ai/',status:'complete'};
  const win={type:'normal',state:'normal',id:2,focused:false};
  const session={museTabId:7,trackedAvailability:'composer_missing',unreadySince:Date.now()-12000};
  let switchAway=false;
  const ctx={setTimeout(fn){if(switchAway)win.focused=false;fn();},chrome:{
    storage:{local:{setAccessLevel:async()=>{}},session:{get:async()=>({...session}),set:async v=>Object.assign(session,v)}},
    tabs:{get:async()=>tab,onRemoved:event},
    windows:{get:async()=>({...win}),getLastFocused:async()=>({id:9,focused:true}),
      update:async(id,v)=>{calls.push([id,v.focused]);win.focused=id===win.id && v.focused;}},
    alarms:{get:async()=>({}),onAlarm:event},runtime:{onMessage:event,onInstalled:event,onStartup:event}
  }};
  runInNewContext(source+';globalThis.wake=wakeStalledWindow',ctx);
  for (const key of ['leasedTabId','protectedTabId']) {
    session[key]=7;
    assert.equal(await ctx.wake(7),false);
    delete session[key];
  }
  tab.active=false;
  assert.equal(await ctx.wake(7),false);
  tab.active=true;
  assert.deepEqual(await Promise.all([ctx.wake(7),ctx.wake(7)]),[true,false]);
  assert.deepEqual(calls,[[2,true],[9,true]]);
  assert.equal(await ctx.wake(7),false);
  session.lastWindowWakeAt-=181000;
  switchAway=true;
  assert.equal(await ctx.wake(7),true);
  assert.deepEqual(calls,[[2,true],[9,true],[2,true]]);
});

test('the extension reloads only for a newer local manifest and an idle profile', async () => {
  const source = readFileSync(new URL('../chrome-muse-profile/background.js', import.meta.url), 'utf8');
  const fakeEvent = { addListener() {} };
  let onMessage, diskVersion = '1.5.20', hold = false, reloads = 0, checks = 0;
  let now = Date.now();
  const tab = { id: 1, url: 'https://muse.ai/' };
  const link = { port: 18787, token: 'fixture', name: 'QA' };
  const local = { link };
  const session = { museTabId: tab.id };
  const storage = object => ({
    get: async () => ({ ...object }),
    set: async fields => { Object.assign(object, fields); },
  });
  runInNewContext(source, {
    AbortSignal, Date: { now: () => now },
    fetch: async (url, options) => {
      if (url === 'chrome-extension://test/manifest.json') {
        assert.equal(options.cache, 'no-store');
        checks++;
        return { ok: true, json: async () => ({ version: diskVersion }) };
      }
      const data = JSON.parse(options.body);
      return { ok: true, json: async () => ({ command: null, ...(data.watchdog && hold ? { hold } : {}) }) };
    },
    chrome: {
      storage: { local: { ...storage(local), setAccessLevel: async () => {} }, session: storage(session) },
      tabs: { get: async () => tab, update: async () => {}, onRemoved: fakeEvent },
      alarms: { get: async () => ({}), onAlarm: fakeEvent },
      runtime: { onStartup: fakeEvent, onInstalled: fakeEvent, getManifest: () => ({ version: '1.5.20' }),
        getURL: file => 'chrome-extension://test/' + file, reload: () => { reloads++; },
        onMessage: { addListener: fn => { onMessage = fn; } } },
    },
  });
  const poll = fields => new Promise(resolve => onMessage(
    { type: 'poll', ready: true, availability: 'ready', canUpdate: true, ...fields },
    { frameId: 0, url: tab.url, tab }, resolve,
  ));
  await poll({ canUpdate: false });
  await poll({ activeId: 'active' });
  assert.equal(checks, 0);
  await poll();
  assert.equal(reloads, 0);
  assert.equal(checks, 1);
  diskVersion = '1.5.21';
  now += 31000;
  hold = true;
  await poll();
  assert.equal(reloads, 0);
  now += 31000;
  hold = false;
  await poll();
  assert.equal(reloads, 1);
  assert.equal(local.localUpdate.tabId, 1);
  now += 31000;
  await poll();
  assert.equal(reloads, 1, 'retry cooldown stops reload loops');
});


test('two missing marker checks release an unconfirmed turn without resending', async () => {
  const profiles = new ChromeProfiles();
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts: [account] } = await pairProfiles(request, base, 1);
    const {id} = await (await request('/v1/videos',{prompt:'Test marker'})).json();
    const {tab} = account;
    const poll = () => profiles.poll(account.id, {tab, ready:true, protocol:2, resumeCapable:true, extensionVersion:'1.5.30'}).command;
    assert.equal(poll().id,id);
    profiles.begin(account.id,{id,tab,thread:'https://muse.ai/'});
    await profiles.finish(account.id,{id,tab,observeAgain:true});
    for (let i=0; i<2;i++) {
      const resume = poll();
      assert.equal(resume.resumeThread,'https://muse.ai/');
      assert.equal(resume.files,undefined);
      await profiles.finish(account.id,{id,tab,observeAgain:true,markerMissing:true});
    }
    const result = await waitTask(request,'/v1/videos/'+id);
    assert.equal(result.status,'failed');
    assert.match(result.error,/hai lần/);
    assert.equal(poll(),null);
    assert.equal(profiles.readiness(account.id).ready,false);
    assert.equal(profiles.list().profiles[0].availability,'turn_missing');
    const stats = await (await request('/admin/chrome-profiles')).json();
    assert.equal(stats.profiles[0].last_delivery.video.ok, false);
    profiles.missingTurnUntil.set(account.id,Date.now()-1);
    assert.equal(profiles.readiness(account.id).ready,true);
  },{profiles});
});

test('resuming chat after a stuck composer keeps the original generation', async () => {
  const profiles = new ChromeProfiles();
  await withGateway(new FakeBrowser(), async (request, base) => {
    const { accounts: [account] } = await pairProfiles(request, base, 1);
    const response = request('/v1/chat/completions',{ messages:[{role:'user',content:'A title'}] });
    const {tab}=account;
    const poll = () => profiles.poll(account.id,{tab, ready:true, protocol:2, resumeCapable:true}).command;
    let cmd;
    for(let i=0;i<80&&!cmd;i++) {
      await new Promise(resolve=>setTimeout(resolve,10));
      cmd=poll();
    }
    const {id}=cmd;
    assert.equal(cmd.resumeChat,true);
    profiles.begin(account.id,{id,tab,thread:'https://muse.ai/'});
    await profiles.finish(account.id,{id,tab,observeAgain:true});
    const resumed = poll();
    assert.equal(resumed.id,id);
    assert.equal(resumed.resumeThread,'https://muse.ai/');
    await profiles.finish(account.id,{id,tab,reply:'Recovered title'});
    assert.equal((await (await response).json()).choices[0].message.content,'Recovered title');
  },{profiles});
});

test('a submitted video reconnects to the same turn after the working tab reloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-resume-'));
  const profiles = new ChromeProfiles(undefined, dir, { staleLeaseMs: 180 });
  try {
    await withGateway(new FakeBrowser(), async (request, base) => {
      const { accounts: [account], call } = await pairProfiles(request, base, 1);
      const send = async (path, body) => call('/extension/' + path, 'POST', body, account.token);
      const status = { tab: account.tab, ready: true, protocol: 2, resumeCapable: true };
      const { id } = await (await request('/v1/videos', { prompt: 'Film once and resume observation' })).json();
      const { command } = await (await send('poll', status)).json();
      assert.equal(command.resumeSupported, true);
      // The response that assigned the command was lost. Polling again offers the same id.
      assert.equal((await (await send('poll', status)).json()).command.id, command.id);
      const job = profiles.pending.get(account.id);
      const waitForDisconnect = async () => {
        for (let attempt = 0; attempt < 80 && !job.reconnecting; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(job.reconnecting, true);
      };
      await waitForDisconnect();
      const replacement = { ...status, tab: randomUUID() };
      const unsent = (await (await send('poll', replacement)).json()).command;
      assert.equal(unsent.id, command.id);
      assert.equal(unsent.resumeThread, undefined);
      assert.deepEqual(unsent.files, []);
      const before = { id: command.id, tab: replacement.tab, thread: 'https://muse.ai/' };
      assert.equal((await send('begin', { ...before, tab: status.tab })).status, 404);
      assert.equal((await send('begin', before)).status, 200);
      assert.equal((await send('begin', before)).status, 200);
      const thread = 'https://muse.ai/chat/recovery-test';
      assert.equal((await (await send('poll', { ...replacement, activeId: command.id, activeThread: thread })).json()).command, null);
      await waitForDisconnect();
      assert.equal((await (await send('poll', { watchdog: true })).json()).recover, 'wake_reload');
      const path = '/v1/videos/' + id;
      assert.equal((await (await request(path)).json()).status, 'in_progress');
      const tab = randomUUID();
      const resumed = (await (await send('poll', {
        ...status, tab, ready: false, blocked: true, availability: 'busy_page',
      })).json()).command;
      assert.equal(resumed.id, command.id);
      assert.equal(resumed.resumeThread, thread);
      assert.equal(resumed.files, undefined);
      assert.equal((await send('begin', { ...before, tab, thread })).status, 409);

      const acknowledgement = { id: resumed.id, tab, reply: 'Đã nhận lệnh — đang dựng lại clip lão quan.' };
      const uncertain = { id: resumed.id, tab, recoverTab: true,
        error: 'Tab Muse bị mất kết nối ("Không xác nhận là đã gửi").' };
      assert.equal((await send('result', uncertain)).status, 200);
      const check = (await (await send('poll', { ...status, tab })).json()).command;
      assert.equal(check.id, resumed.id);
      assert.equal(check.resumeThread, thread);
      assert.equal(check.files, undefined);
      assert.equal((await send('result', acknowledgement)).status, 200);
      assert.equal((await (await request(path)).json()).status, 'in_progress');
      const followup = (await (await send('poll', { ...status, tab })).json()).command;
      assert.equal(followup.id, resumed.id);
      assert.equal(followup.resumeThread, thread);
      assert.equal(followup.files, undefined);

      const contents = Buffer.alloc(1100, 7);
      contents.write('ftyp', 4);
      const chunk = { id: resumed.id, tab, offset: 0, data: contents.toString('base64') };
      assert.equal((await send('video-chunk', { ...chunk, tab: replacement.tab })).status, 404);
      assert.deepEqual(await (await send('video-chunk', chunk)).json(), { size: 1100 });
      assert.deepEqual(await (await send('video-chunk', chunk)).json(), { size: 1100 });
      const result = { id: resumed.id, tab, videoUploaded: true };
      assert.equal((await send('result', result)).status, 200);
      assert.equal((await send('result', result)).status, 200);
      const final = await waitTask(request, path);
      assert.equal(final.status, 'completed');
      assert.deepEqual(Buffer.from(await (await request(final.video_url)).arrayBuffer()), contents);
    }, { profiles });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repeating a Browser submission with the same idempotency key returns its original task', async () => {
  const driver = new FakeBrowser();
  await withGateway(driver, async (request, base) => {
    const requestWithKey = prompt => fetch(base + '/v1/videos', {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json',
        'Idempotency-Key': 'a'.repeat(32) },
      body: JSON.stringify({ prompt }),
    });
    const first = await (await requestWithKey('Render once')).json();
    const retry = await (await requestWithKey('Render once')).json();
    assert.equal(first.id, retry.id);
    assert.equal((await requestWithKey('Another prompt')).status, 409);
    assert.equal((await waitTask(request, '/v1/videos/' + first.id)).status, 'completed');
    assert.equal(driver.sent.length, 1);
  });
});

test('gateway restart and late media keep the original task and observe only its submitted turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-checkpoint-'));
  const file = join(dir, 'profiles.json');
  let id, account;
  const thread = 'https://muse.ai/chat/late';
  const post = { method: 'POST', headers: { Authorization: 'Bearer fixture-key',
    'Content-Type': 'application/json', 'Idempotency-Key': '3'.repeat(32) },
    body: JSON.stringify({ prompt: 'One single take' }) };
  try {
    await withGateway(new FakeBrowser(), async (request, base) => {
      const { accounts, call } = await pairProfiles(request, base, 1);
      [account] = accounts;
      id = (await (await fetch(base + '/v1/videos', post)).json()).id;
      const poll = { tab: account.tab, ready: true, protocol: 2, resumeCapable: true };
      const { command } = await (await call('/extension/poll', 'POST', poll, account.token)).json();
      assert.equal(command.id, id);
      assert.equal((await call('/extension/begin', 'POST', { id, tab: account.tab, thread }, account.token)).status, 200);
      assert.equal(JSON.parse(readFileSync(join(dir, 'browser-submissions.json')))[0].thread, thread);
    }, { profiles: new ChromeProfiles(file) });
    const journal = join(dir, 'browser-submissions.json');
    const [original] = JSON.parse(readFileSync(journal));
    const second = { ...original, id: randomUUID(), submission: undefined, thread: thread + '-2' };
    writeFileSync(journal, JSON.stringify([original, second]));
    await withGateway(new FakeBrowser(), async (request, base) => {
      const tab = randomUUID();
      const send = async (path, body) => (await fetch(base + '/extension/' + path, {
        method: 'POST', headers: { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tab, ...body }),
      })).json();
      assert.equal((await (await fetch(base + '/v1/videos', post)).json()).id, id);
      const poll = { ready: true, protocol: 2 };
      assert.equal((await send('poll', poll)).command, null);
      const legacy = { ...poll, resumeCapable: true, extensionVersion: '1.5.21' };
      const first = (await send('poll', legacy)).command;
      assert.equal(first.resumeThread, thread);
      assert.equal(first.timeoutMs, 45000);
      assert.equal((await send('result', { id, timedOut: true })).accepted, true);
      assert.equal((await send('poll', legacy)).command, null);
      assert.equal((await send('poll', { watchdog: true })).hold, undefined);
      for (let attempt = 0; attempt < 2; attempt++) {
        const { command } = await send('poll', { ...poll, resumeCapable: true });
        assert.equal(command.id, id);
        assert.equal(command.resumeThread, thread);
        assert.equal(command.files, undefined);
        if (attempt === 0) assert.equal((await send('result', { id, timedOut: true })).accepted, true);
      }
      const media = 'https://muse.ai/files/late/scene.mp4';
      assert.equal((await send('result', { id, media: [media] })).accepted, true);
      assert.equal((await waitTask(request, '/v1/videos/' + id)).url, media);
      const next = (await send('poll', { ...poll, resumeCapable: true })).command;
      assert.equal(next.id, second.id);
      assert.equal(next.resumeThread, second.thread);
      assert.equal(next.files, undefined);
      const secondMedia = 'https://muse.ai/files/late/scene2.mp4';
      await send('result', { id: second.id, media: [secondMedia] });
      assert.equal((await waitTask(request, '/v1/videos/' + second.id)).url, secondMedia);
    }, { profiles: new ChromeProfiles(file) });
    await withGateway(new FakeBrowser(), async (request, base) => {
      assert.equal((await (await fetch(base + '/v1/videos', post)).json()).id, id);
      assert.equal((await (await request('/v1/videos/' + id)).json()).status, 'completed');
    }, { profiles: new ChromeProfiles(file) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a video acknowledgement can sit idle for 12 seconds before Muse adds the file', async () => {
  let now = 0;
  const user = { isConnected: true, innerText: '[Studio: scene8]', compareDocumentPosition: node => node === user ? 0 : 4 };
  const ack = { innerText: 'Đã nhận lệnh — đang dựng lại clip lão quan. Xong tôi gửi file ngay tại đây.', querySelectorAll: () => [] };
  const file = { innerText: 'Xong', querySelectorAll: () => [{ href: 'https://muse.ai/files/scene8.mp4' }] };
  const context = {
    URL, crypto: { randomUUID }, location: new URL('https://muse.ai/'),
    Date: { now: () => now }, Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    setTimeout(fn, ms) { now += ms; fn(); },
    document: {
      visibilityState: 'visible', querySelector: () => null,
      querySelectorAll: selector => selector.endsWith('[data-message-role="user"]') ? [user]
        : selector.endsWith('[data-message-role="assistant"]') ? (now >= 12000 ? [ack, file] : [ack]) : [],
    },
  };
  const source = readFileSync(new URL('../chrome-muse-profile/muse.js', import.meta.url), 'utf8');
  runInNewContext(source.replace('  void loop();', '  editor = () => ({}); globalThis.run = run;'), context);
  const result = await context.run({ id: 'scene8', kind: 'video', resumeThread: context.location.href,
    resumeSupported: true, chatMode: 'main', prompt: '', timeoutMs: 20000 });
  assert.equal(result.media[0], 'https://muse.ai/files/scene8.mp4');
});

test('collapsed turns and soft wraps preserve only the exact Studio marker', () => {
  const source = readFileSync(new URL('../chrome-muse-profile/muse.js', import.meta.url), 'utf8');
  const context = { crypto: { randomUUID }, document: {} };
  runInNewContext(source.replace('  void loop();','  globalThis.check = hasStudioMarker;'),context);
  const id = randomUUID();
  const folded = { innerText: '...', textContent: '[Studio:\n'+id.slice(0,8)+'\u200b'+id.slice(8)+']' };
  assert.equal(context.check(folded,id),true);
  assert.equal(context.check(folded,id.slice(0,-1)),false);
  assert.equal(context.check({value:'[Studio: '+id+']'},id),true);
  assert.equal(context.check({innerText:'Some other text '+id},id),false);
});

test('restored tab reports absent marker only after history has loaded', async () => {
  for (const populated of [true, false]) {
    let now = 0;
    const user = { isConnected:true, innerText:'[Studio: other]' };
    const context = {
      URL, crypto:{randomUUID}, location:new URL('https://muse.ai/'),
      Date:{now:()=>now}, Node:{DOCUMENT_POSITION_FOLLOWING:4},
      setTimeout(fn,ms) { now+=ms; fn(); },
      document:{
        visibilityState:'visible',querySelector:()=>null,
        querySelectorAll:s=>populated && s.endsWith('[data-message-role="user"]') ? [user] : [],
      },
    };
    const source=readFileSync(new URL('../chrome-muse-profile/muse.js',import.meta.url),'utf8');
    runInNewContext(source.replace('  void loop();','  editor = () => ({}); globalThis.run = run;'),context);
    const result=await context.run({id:'missing', kind:'video', resumeThread:context.location.href,
      resumeSupported:true, chatMode:'main',prompt:'',timeoutMs:65000});
    assert.equal(result.markerMissing,populated);
    assert.equal(result.observeAgain,true);
    assert.ok(now>=60000);
  }
});

test('a draft in the composer is kept intact', () => {
  const {hasDraft}=composerFixture({});
  const field={textContent:'Tin nhắn của tôi',closest:()=>({querySelector:()=>null})};
  assert.equal(hasDraft(field),true);
  assert.equal(field.textContent,'Tin nhắn của tôi');
  field.textContent=' ';
  assert.equal(hasDraft(field),false);
  field.closest=()=>({querySelector:()=>({files:[{}]})});
  assert.equal(hasDraft(field),true);
});

function composerFixture(document) {
  const source = readFileSync(new URL('../chrome-muse-profile/muse.js', import.meta.url), 'utf8');
  const context = {
    document, navigator:{onLine:true}, URL, location: { origin: 'https://muse.ai' }, crypto: { randomUUID },
    setTimeout, clearTimeout,
  };
  runInNewContext(source.replace('  void loop();',
    '  globalThis.composer = { editor, activateEditor, composerAvailable, readyToLease, sendButton, prepareVideoCard, attachmentVideoSource, sendUnconfirmed, shouldRefreshTurn, hasDraft };'), context);
  return context.composer;
}

test('stalled media gets one early observation refresh, never during approval, activity or a resume', () => {
  const { shouldRefreshTurn } = composerFixture({});
  const turn = { kind: 'video', resumeSupported: true, idleMs: 150000 };
  assert.equal(shouldRefreshTurn({ ...turn, kind: 'script', idleMs: 45000 }), true);
  assert.equal(shouldRefreshTurn({ ...turn, kind: 'script', idleMs: 44999 }), false);
  assert.equal(shouldRefreshTurn(turn), true);
  assert.equal(shouldRefreshTurn({ ...turn, idleMs: 149999 }), false);
  assert.equal(shouldRefreshTurn({ ...turn, idleMs: 15000, warning: true }), true);
  assert.equal(shouldRefreshTurn({ ...turn, kind: 'image', idleMs: 90000 }), true);
  for (const state of [{ interacted: true }, { needsApproval: true }, { resumeThread: 'https://muse.ai/' },
    { hasOutput: true }, { resumeSupported: false }, { kind: null }]) {
    assert.equal(shouldRefreshTurn({ ...turn, warning: true, ...state }), false);
  }
});

test('only a send warning in the current message is relevant', () => {
  const { sendUnconfirmed } = composerFixture({});
  const parentElement = { innerText: 'Không xác nhận là đã gửi' };
  assert.equal(sendUnconfirmed({ innerText: 'A character says not confirmed yet', parentElement }), false);
  assert.equal(sendUnconfirmed({ innerText: 'Scene 1\nKhông xác nhận là đã gửi' }), true);
  assert.equal(sendUnconfirmed({ innerText: 'Scene 1\nFailed to send.' }), true);
});

test('a focusable Message box does not lease work while chat is still loading', () => {
  let busy = false, controls = false;
  const root = {closest:()=>null, querySelector:()=>controls ? {} : null, querySelectorAll:()=>[]};
  const input = {closest:()=>root};
  const message = {getClientRects:()=>[{}],matches:()=>busy,querySelectorAll:()=>[]};
  const doc = {readyState:'complete',querySelectorAll:q=>q==='[data-message-item]'?[message]:[]};
  const {readyToLease}=composerFixture(doc);
  assert.equal(readyToLease(null,0),false);
  assert.equal(readyToLease(input,5000),false);
  controls=true;
  assert.equal(readyToLease(input,5100),false);
  assert.equal(readyToLease(input,7500),false);
  busy=true;
  assert.equal(readyToLease(input,8500),false);
  busy=false;
  assert.equal(readyToLease(input,10000),false);
  assert.equal(readyToLease(input,12500),true);
  assert.equal(readyToLease({...input},13000),false);
  doc.readyState='loading';
  assert.equal(readyToLease(input,18000),false);
});

test('the visible Muse placeholder can be activated but is not ready for a lease', async () => {
  let hydrated = false;
  const visible = () => [{}];
  const placeholder = {
    getClientRects: visible, getAttribute: () => null,
    matches: selector => selector === '[data-hatch-composer-prehydration-input]',
    focus() {}, click() { hydrated = true; },
  };
  const editor = {
    getClientRects: visible, getAttribute: () => null, matches: () => false, isContentEditable: true,
    closest: selector => selector.includes('[data-hatch-composer-root]') ? {} : null,
  };
  const composer = composerFixture({
    querySelectorAll: selector => selector === '[data-hatch-composer-prehydration-input]'
      ? (hydrated ? [] : [placeholder]) : (hydrated ? [editor] : []),
  });
  assert.equal(composer.editor(), null);
  assert.equal(composer.readyToLease(composer.editor(),5000),false);
  assert.equal(composer.composerAvailable(), placeholder);
  assert.equal(await composer.activateEditor(Date.now() + 100), editor);
});

test('a Vietnamese chat field outside the old root wins over global search and scopes send', () => {
  const field = (label, parent = null) => ({
    getClientRects: () => [{}], closest: () => null, matches: () => false, isContentEditable: true, parentElement: parent,
    getAttribute: attr => attr === 'placeholder' ? label : null,
  });
  const button = label => ({
    getClientRects: () => [{}], matches: () => false, dataset: {},
    getAttribute: attr => attr === 'aria-label' ? label : null,
  });
  const microphone = button('Giọng nói');
  const send = button('Gửi tin nhắn');
  let buttons = [microphone];
  const panel = {
    matches: () => false, parentElement: null,
    querySelector: selector => selector.includes('input[type="file"]') ? {} : null,
    querySelectorAll: () => buttons,
  };
  const search = field('Tìm kiếm');
  const editor = field('Nhắn tin', panel);
  const composer = composerFixture({ querySelectorAll: () => [search, editor] });
  assert.equal(composer.editor(), editor);
  assert.equal(composer.sendButton(), null);
  buttons = [microphone, send];
  assert.equal(composer.sendButton(), send);
});

test('Muse can write into an editable field that still carries the prehydration marker', async () => {
  const textarea = {
    getClientRects: () => [{}], getAttribute: () => null,
    matches: selector => selector.includes('textarea'),
    closest: selector => selector.includes('[data-hatch-composer-prehydration-input]') ? textarea : null,
  };
  const composer = composerFixture({ querySelectorAll: () => [textarea] });
  assert.equal(await composer.activateEditor(Date.now() + 100), textarea);
});

test('a late play button activates just once on the observed attachment', () => {
  const { prepareVideoCard } = composerFixture({ querySelectorAll: () => [] });
  const prepared = { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap() };
  let buttons = [], scrolls = 0, plays = 0;
  const video = { preload: 'none' };
  const card = { getClientRects: () => [{}], getAttribute: () => null, scrollIntoView() { scrolls++; }, querySelector: () => video, querySelectorAll: () => buttons };
  prepareVideoCard(card, prepared);
  buttons = [{ getClientRects: () => [{}], getAttribute: () => 'Phát video', click() { plays++; } }];
  prepareVideoCard(card, prepared);
  prepareVideoCard(card, prepared);
  assert.deepEqual([scrolls, plays, video.preload], [1, 1, 'auto']);
});

test('an attachment can deliver an MP4 download without a mounted video player', () => {
  const { attachmentVideoSource } = composerFixture({});
  const link = (href, filename = '', type = '') => ({ href, type, getAttribute: () => filename });
  const stale = 'https://muse.ai/files/old.mp4';
  const fresh = 'blob:https://muse.ai/current-scene';
  const card = { querySelector: () => null, querySelectorAll: () => [
    link('https://muse.ai/files/poster.png'), link('https://other.invalid/movie.mp4'),
    link(stale), link(fresh, 'scene.mp4'),
  ] };
  assert.equal(attachmentVideoSource([card], new Set([stale])), fresh);
  assert.equal(attachmentVideoSource([card], new Set([stale, fresh])), null);
});

test('a video preview opens once and binds only the viewer opened by that card', () => {
  const dialogs = [{ getClientRects: () => [{}] }];
  const viewer = { getClientRects: () => [{}] };
  const { prepareVideoCard } = composerFixture({ querySelectorAll: () => dialogs });
  const state = { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap() };
  let opened = 0;
  const card = {
    getClientRects: () => [{}], getAttribute: name => name === 'data-testid' ? 'hatch-chat-attachment-presentation-video' : null,
    scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [],
    click() { opened++; dialogs.push(viewer); },
  };
  prepareVideoCard(card, state);
  prepareVideoCard(card, state);
  assert.equal(opened, 1);
  assert.equal(state.viewers.get(card)(), viewer);
});

test('a thumbnail handler can mount a matching video dialog after the click returns', () => {
  const dialogs = [];
  const { prepareVideoCard } = composerFixture({ querySelectorAll: () => dialogs });
  const state = { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap() };
  let plays = 0;
  const image = { currentSrc: 'blob:https://muse.ai/cover8', closest: () => null,
    getAttribute: () => null, click() { plays++; } };
  const card = {
    getClientRects: () => [{}], getAttribute: key => key === 'data-testid' ? 'hatch-chat-attachment-presentation-video' : null,
    scrollIntoView() {}, querySelector: sel => sel === 'img' ? image : null, querySelectorAll: () => [],
    click() { assert.fail('the outer card does not own the preview action'); },
  };
  prepareVideoCard(card, state);
  const dialog = poster => ({ getClientRects: () => [{}], querySelector: () => ({ poster }) });
  dialogs.push(dialog('blob:https://muse.ai/another-cover'));
  assert.equal(state.viewers.get(card)(), null);
  const correct = dialog(image.currentSrc);
  dialogs.push(correct);
  assert.equal(state.viewers.get(card)(), correct);
  prepareVideoCard(card, state);
  assert.equal(plays, 1);
});

test('a detached Muse player must be newly opened, unique and outside unrelated chat turns', () => {
  const player = (poster, owner = null) => ({ poster, isConnected: true,
    getClientRects: () => [{}], closest: () => owner });
  const videos = [player('cover')];
  const { prepareVideoCard } = composerFixture({ querySelectorAll: selector => selector === 'video' ? videos : [] });
  const state = { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap(), portals: new WeakMap() };
  const card = { getClientRects: () => [{}], getAttribute: key => ({
    'data-testid': 'hatch-chat-attachment-presentation-video', 'data-hatch-video-poster': 'cover',
  })[key], scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [], click() {} };
  prepareVideoCard(card, state);
  const resolve = state.portals.get(card);
  videos.push(player(''));
  assert.equal(resolve(), null, 'the floating avatar has no matching poster');
  videos.pop();
  videos.push(player('cover', {}));
  assert.equal(resolve(), null);
  videos.push(player('wrong'));
  assert.equal(resolve(), null);
  const correct = player('cover');
  videos.push(correct);
  assert.equal(resolve(), null);
  videos.splice(2, 1);
  assert.equal(resolve(), correct);
});

test('the Muse avatar cannot be selected as the newly opened 16:9 player', () => {
  const videos = [];
  const { prepareVideoCard } = composerFixture({ querySelectorAll: selector => selector === 'video' ? videos : [] });
  const state = { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap(), portals: new WeakMap() };
  const card = { getClientRects: () => [{}], getAttribute: key => ({
    'data-testid': 'hatch-chat-attachment-presentation-video', 'data-hatch-video-wrapper': 'true',
  })[key], scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [], click() {} };
  prepareVideoCard(card, state);
  const resolve = state.portals.get(card);
  const avatar = { getClientRects: () => [{}], closest: () => null,
    videoWidth: 480, videoHeight: 480, duration: 4.96, loop: true };
  videos.push(avatar);
  assert.equal(resolve(), null);
  const actual = { ...avatar, videoWidth: 1280, videoHeight: 720, duration: 8 };
  videos.push(actual);
  assert.equal(resolve(), actual);
});

test('the named animated-video control inside a Muse card receives the click', () => {
  const { prepareVideoCard } = composerFixture({ querySelectorAll: () => [] });
  let plays = 0;
  const control = { getClientRects: () => [{}], click() { plays++; },
    getAttribute: key => key === 'aria-label' ? 'Mở video có hoạt ảnh canh-08.mp4' : null };
  const card = { getClientRects: () => [{}],
    getAttribute: key => key === 'data-testid' ? 'hatch-chat-attachment-presentation-video' : null,
    scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [control],
    click() { assert.fail('clicking the outer card misses the nested role=button handler'); } };
  prepareVideoCard(card, { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap() });
  assert.equal(plays, 1);
});

test('new workers page through late history once without issuing a second Send', async () => {
  for (const found of [true, false]) {
    const profiles = new ChromeProfiles();
    await withGateway(new FakeBrowser(), async (request, base) => {
      const {accounts:[a]} = await pairProfiles(request,base,1);
      const {id} = await (await request('/v1/videos',{prompt:'late marker'})).json();
      const tab=a.tab, thread='https://muse.ai/chat/test';
      const tick=()=>profiles.poll(a.id,{tab,ready:true,protocol:2,resumeCapable:true,extensionVersion:'1.5.34'}).command;
      assert.equal(tick().id,id);
      profiles.begin(a.id,{id,tab,thread});
      await profiles.finish(a.id,{id,tab,observeAgain:true});
      for (const ms of [30000,30000,45000]) {
        const read=tick();
        assert.equal(read.id,id);
        assert.equal(read.resumeThread,thread);
        assert.equal(read.lookupMs,ms);
        assert.equal(read.files,undefined);
        if(ms===45000) assert.equal(read.prompt,'');
        if(ms===45000 && found) await profiles.finish(a.id,{id,tab,media:['https://muse.ai/files/example.mp4']});
        else await profiles.finish(a.id,{id,tab,observeAgain:true,markerMissing:true});
      }
      const status=await waitTask(request,'/v1/videos/'+id);
      assert.equal(status.status,found?'completed':'failed');
      if(!found) assert.equal(status.error_code,'turn_unconfirmed');
      assert.equal(tick(),null);
    },{profiles});
  }
});

test('a provisional side URL must not navigate away from the assigned conversation', () => {
  const source=readFileSync(new URL('../chrome-muse-profile/muse.js',import.meta.url),'utf8');
  const ctx={URL,crypto:{randomUUID},document:{}};
  runInNewContext(source.replace('  void loop();','  globalThis.resume = resumeDestination;'),ctx);
  const side={chatMode:'side',resumeThread:'https://muse.ai/thread/new'};
  const here=new URL('https://muse.ai/thread/resolved-123?q=1');
  assert.equal(ctx.resume(side,here),null);
  assert.equal(ctx.resume({...side,resumeThread:'https://muse.ai/thread/other'},here),'https://muse.ai/thread/other');
  assert.equal(ctx.resume({...side,chatMode:'main',resumeThread:'https://muse.ai/'},here),'https://muse.ai/');
  assert.throws(()=>ctx.resume({...side,resumeThread:'https://example.com/thread/new'},here));
});

test('empty side draft releases the slot after bounded reads but leaves hydrated and active chats alone', async () => {
  for (const situation of ['empty','legacy','loading','generating','assigned','reply']) {
    const profiles = new ChromeProfiles();
    await withGateway(new FakeBrowser(),async(request,base)=>{
      const {accounts:[a]}=await pairProfiles(request,base,1);
      const {id}=await (await request('/v1/videos',{prompt:'side draft'})).json();
      const tab=a.tab, thread='https://muse.ai/thread/'+(situation==='assigned'?'123':'new');
      const tick=(extra={})=>profiles.poll(a.id,{tab,ready:true,protocol:2,resumeCapable:true,extensionVersion:'1.5.35',...extra}).command;
      assert.equal(tick().chatMode,'side');
      profiles.begin(a.id,{id,tab,thread});
      const missing={id,tab,observeAgain:true,recoverTab:situation!=='generating',
        error:'Muse chưa xác nhận đã gửi yêu cầu.',...(['legacy','assigned'].includes(situation)?{}:{emptyDraft:situation!=='loading'})};
      await profiles.finish(a.id,missing);
      for(let i=0;i<3;i++) {
        const command=tick();
        assert.equal(command.resumeThread,thread);
        assert.equal(command.files,undefined);
        tick({activeId:id,stage:'Tìm mã lượt Muse (0 lượt hiển thị, 27s)',...(situation==='reply'?{turnEvidence:'reply'}:{})});
        await profiles.finish(a.id,missing);
      }
      if(['empty','legacy'].includes(situation)) {
        const result=await waitTask(request,'/v1/videos/'+id);
        assert.equal(result.error_code,'turn_unconfirmed');
        assert.equal(tick(),null);
      } else {
        assert.equal(tick().resumeThread,thread);
        await profiles.finish(a.id,{id,tab,media:['https://muse.ai/files/demo.mp4']});
        assert.equal((await waitTask(request,'/v1/videos/'+id)).status,'completed');
      }
    },{profiles});
  }
});

test('virtual history lookup pages back with overlap and returns to newest', () => {
  const source=readFileSync(new URL('../chrome-muse-profile/muse.js',import.meta.url),'utf8');
  const steps=[];
  const row={parentElement:{scrollHeight:8000,clientHeight:500,scrollBy:(x,y)=>steps.push(y)},scrollIntoView:()=>steps.push('latest')};
  const context={crypto:{randomUUID},document:{querySelectorAll:()=>[row]}, getComputedStyle:()=>({overflowY:'auto'})};
  runInNewContext(source.replace('  void loop();','  globalThis.step = historyStep;'),context);
  for(const t of [1000,10000,26000]) context.step([row],t,30000,true);
  assert.deepEqual(steps,['latest',-360,'latest']);
});

test('a freshly hydrated composer must remain stable and online before use', async () => {
  let now=0;
  const context={crypto:{randomUUID},location:new URL('https://muse.ai/'),
    navigator:{onLine:true}, Date:{now:()=>now},setTimeout(fn,ms){now+=ms;fn();},
    document:{visibilityState:'visible',querySelector:()=>null,querySelectorAll:()=>[]}};
  const source=readFileSync(new URL('../chrome-muse-profile/muse.js',import.meta.url),'utf8');
  runInNewContext(source.replace('  void loop();','  globalThis.stable = stableInput;'),context);
  const old={}, fresh={};
  assert.equal(await context.stable(()=>now<600?old:fresh,3000,1000),fresh);
  assert.ok(now>=1600);
  context.navigator.onLine=false;
  assert.equal(await context.stable(()=>fresh,4000,500),null);
  context.navigator.onLine=true;
  const item={getClientRects:()=>[1],closest:()=>null,innerText:'Đang kết nối lại…'};
  context.document.querySelectorAll=s=>s.includes('connection')?[item]:[];
  assert.equal(await context.stable(()=>fresh,5200,500),null);
});

test('ten waves on five profiles: lost acknowledgements resume without duplicate sends', async () => {
  const profiles=new ChromeProfiles();
  await withGateway(new FakeBrowser(), async(request,base)=>{
    const {accounts}=await pairProfiles(request,base,5);
    const sends=new Set();
    for(let wave=0;wave<10;wave++){
      const submit=async key=>{
        const reply=await fetch(base+'/v1/videos',{method:'POST',
          headers:{Authorization:'Bearer fixture-key','Content-Type':'application/json','Idempotency-Key':key},
          body:JSON.stringify({prompt:'Test '+key})});
        assert.equal(reply.status,202);
        return (await reply.json()).id;
      };
      const ids=await Promise.all(accounts.map(async()=>{
        const key=randomUUID().replaceAll('-','');
        const [a,b]=await Promise.all([submit(key),submit(key)]);
        assert.equal(a,b);
        return a;
      }));
      await Promise.all(accounts.map(async ({id,tab})=>{
        const tick=()=>profiles.poll(id,{tab,ready:true,resumeCapable:true,extensionVersion:'1.5.35',protocol:2}).command;
        const cmd=tick();
        assert.ok(ids.includes(cmd.id));
        assert.ok(!sends.has(cmd.id));
        sends.add(cmd.id);
        const thread='https://muse.ai/chat/'+cmd.id;
        profiles.begin(id,{id:cmd.id,tab,thread});
        await profiles.finish(id,{id:cmd.id,tab,observeAgain:true});
        const read=tick();
        assert.equal(read.resumeThread,thread);
        assert.equal(read.id,cmd.id);
        assert.equal(read.files,undefined);
        await profiles.finish(id,{id:cmd.id,tab,media:['https://muse.ai/files/'+cmd.id+'.mp4']});
      }));
      for(const id of ids){
        const done=await waitTask(request,'/v1/videos/'+id);
        assert.equal(done.video_url,'https://muse.ai/files/'+id+'.mp4');
      }
      assert.equal((await (await request('/admin/accounts')).json()).stats.busy,0);
    }
    assert.equal(sends.size,50);
  },{profiles});
});
