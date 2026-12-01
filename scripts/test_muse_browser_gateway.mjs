import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGateway } from './muse_browser_gateway.mjs';
import { ChromeProfiles } from './chrome_profiles.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    accounts.push({ id, token, tab: POOL_TABS[index] });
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
