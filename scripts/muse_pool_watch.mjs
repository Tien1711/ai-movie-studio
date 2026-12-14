// Run alongside Studio on Windows. Only reopen paired workers during a job.
import { readFileSync, existsSync, openSync, closeSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export function recoveryNeeded(pool, videos) {
  if (!pool.pool || !pool.profiles.some(p => p.online === false)) return false;
  return pool.profiles.some(p => p.busy) ||
    videos.some(v => ['queued', 'running'].includes(v.status) && (!v.guided && !v.operation ||
      (v.operation?.action === 'production' &&
        (v.operation.options?.mode === 'produce' || v.operation.options?.motion_check === true)) ||
      ['clip', 'image', 'write', 'comic', 'portraits', 'vision_qc'].includes(v.operation?.action)));
}

// A timeout or HTTP error can mean a slow export. Only a refused TCP
// connection is evidence that a listener has actually disappeared.
export function listenerMissing(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = missing => { socket.destroy(); resolve(missing); };
    socket.once('connect', () => done(false));
    socket.once('error', error => done(error.code === 'ECONNREFUSED'));
    socket.setTimeout(2500, () => done(false));
  });
}

export function recoveryGuard(launch, probe = listenerMissing) {
  let misses = 0, attempts = 0, retryAt = 0, healthySince = null;
  return async (port, now = Date.now()) => {
    if (!await probe(port)) {
      misses = 0;
      healthySince ??= now;
      if (now - healthySince >= 60000) { attempts = 0; retryAt = 0; }
      return;
    }
    healthySince = null;
    if (++misses < 3 || now < retryAt) return;
    misses = 0;
    retryAt = now + Math.min(600000, 30000 * 2 ** Math.min(attempts++, 5));
    await launch();
  };
}

// Both Studio instances use one gateway. Arbitrate restarts across watchers.
export async function launchIfMissing(port, launch, probe = listenerMissing) {
  const lock = createServer(socket => socket.end());
  const acquired = await new Promise((resolve, reject) => {
    lock.once('error', err => err.code === 'EADDRINUSE' ? resolve(false) : reject(err));
    lock.listen('\\\\.\\pipe\\ai-movie-studio-gateway-start-' + port, () => resolve(true));
  });
  if (!acquired) return false;
  try {
    if (!await probe(port)) return false;
    launch();
    for (let n = 0; n < 20 && await probe(port); n++) await sleep(500);
    return true;
  } finally { lock.close(); }
}

export function launchService(command, args, cwd, log, env = {}) {
  const fd = openSync(log, 'a', 0o600);
  try {
    const child = spawn(command, args, {
      cwd, windowsHide: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, ...env },
    });
    child.once('error', error => console.error('Service restart:', error.message));
    child.once('spawn', () => console.log(new Date().toISOString(), 'Service started', command, child.pid));
    child.unref();
    return child;
  } finally { closeSync(fd); }
}

async function supervise(port, root, pause, signal) {
  const settings = join(root, 'workspace', '_settings');
  mkdirSync(settings, {recursive: true});
  const gatewayPort = Number(process.env.MUSE_BROWSER_PORT || 18787);
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1 || gatewayPort > 65535 || gatewayPort === port)
    throw new Error('Invalid gateway port');
  const gateway = recoveryGuard(() => launchIfMissing(gatewayPort, () => launchService(process.execPath,
    ['--env-file=.env', 'scripts/muse_browser_gateway.mjs'], process.cwd(), join(settings, 'gateway-recovery.log'))));
  const studio = recoveryGuard(() => launchService(process.env.STUDIO_PYTHON || 'python',
    ['app.py'], root, join(settings, 'studio-recovery.log'), {
      PORT: String(port), STUDIO_HOST: '127.0.0.1', PYTHONUTF8: '1',
      TEMP: join(root, 'workspace'), TMP: join(root, 'workspace'),
    }));
  while (!signal.aborted) {
    if (!existsSync(pause)) {
      for (const [check, value] of [[gateway, gatewayPort], [studio, port]]) {
        try { await check(value); } catch (error) { console.error('Service watch:', error.message); }
      }
    }
    await sleep(5000, undefined, {signal}).catch(() => {});
  }
}

async function monitor(port, root, pause) {
  const headers = process.env.STUDIO_API_KEY ? { 'X-API-Key': process.env.STUDIO_API_KEY } : {};
  const queue = join(root, 'workspace', '_batch_videos', 'batch_queue.json');
  let misses = 0, attempts = 0, retryAfter = 0;
  while (true) {
    if (existsSync(pause)) { await sleep(5000); continue; }
    try {
      const health = await fetch('http://127.0.0.1:' + port + '/api/health',
        { headers, redirect: 'error', signal: AbortSignal.timeout(18000) });
      if (!health.ok) throw new Error('Studio HTTP ' + health.status);
      const state = await health.json();
      if (!state.studio) throw new Error('Unexpected Studio health response');
      if (state.muse_provider !== 'browser') { await sleep(30000); continue; }
      const response = await fetch('http://127.0.0.1:' + port + '/api/settings/muse/chrome-profiles',
        { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error('Studio HTTP ' + response.status);
      const pool = await response.json();
      misses = 0;
      if (!pool.pool || !pool.profiles.some(p => p.online === false)) {
        attempts = 0;
        retryAfter = 0;
        await sleep(10000);
        continue;
      }
      let videos = [];
      try { videos = JSON.parse(readFileSync(queue, 'utf8')).videos; } catch { /* new workspace */ }
      if (!recoveryNeeded(pool, videos) && !(state.muse_busy && pool.pool && pool.profiles.some(p => p.online === false))) {
        attempts = 0;
        retryAfter = 0;
      } else if (Date.now() >= retryAfter) {
        attempts++;
        retryAfter = Date.now() + Math.min(600000, 150000 * attempts);
        console.log(new Date().toISOString(), 'Reopening missing Muse workers, attempt', attempts);
        const child = spawn('cmd.exe', ['/d', '/c', 'start_muse_browsers_silent.bat'], {
          cwd: process.cwd(), windowsHide: true, stdio: 'ignore',
          env: { ...process.env, MUSE_RECOVER_ONLY: '1' },
        });
        child.on('error', err => console.error(err.message));
      }
    } catch (err) {
      misses++;
      console.error(new Date().toISOString(), err.message);
    }
    await sleep(Math.min(60000, 10000 * (1 + misses)));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.argv[2] || 8000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Studio port');
  const guard = createServer(socket => socket.end());
  guard.on('error', err => { if (err.code !== 'EADDRINUSE') throw err; });
  guard.listen('\\\\.\\pipe\\ai-movie-studio-muse-' + port, async () => {
    const root = resolve(process.argv[3] || '.');
    const pause = join(root, 'workspace', '_settings', 'muse-watch.pause');
    const controller = new AbortController();
    try {
      const watching = monitor(port, root, pause);
      if (process.argv.includes('--supervise')) {
        await Promise.race([watching, supervise(port, root, pause, controller.signal)]);
      } else await watching;
    } finally { controller.abort(); guard.close(); }
  });
}
