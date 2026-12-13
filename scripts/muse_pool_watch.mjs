// Run alongside Studio on Windows. Only reopen paired workers during a job.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export function recoveryNeeded(pool, videos) {
  if (!pool.pool || !pool.profiles.some(p => p.online === false)) return false;
  return pool.profiles.some(p => p.busy) ||
    videos.some(v => ['queued', 'running'].includes(v.status) && (!v.guided && !v.operation ||
      ['clip', 'image', 'write', 'comic', 'portraits', 'vision_qc'].includes(v.operation?.action)));
}

async function monitor(port, root) {
  const headers = process.env.STUDIO_API_KEY ? { 'X-API-Key': process.env.STUDIO_API_KEY } : {};
  const queue = join(root, 'workspace', '_batch_videos', 'batch_queue.json');
  let misses = 0, attempts = 0, retryAfter = 0;
  while (true) {
    try {
      const health = await fetch('http://127.0.0.1:' + port + '/api/health',
        { headers, redirect: 'error', signal: AbortSignal.timeout(18000) });
      if (!health.ok) throw new Error('Studio HTTP ' + health.status);
      const state = await health.json();
      if (!state.studio) return;
      if (state.muse_provider !== 'browser') { await sleep(30000); continue; }
      const response = await fetch('http://127.0.0.1:' + port + '/api/settings/muse/chrome-profiles',
        { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error('Studio HTTP ' + response.status);
      const pool = await response.json();
      misses = 0;
      let videos = [];
      try { videos = JSON.parse(readFileSync(queue, 'utf8')).videos; } catch { /* new workspace */ }
      if (!recoveryNeeded(pool, videos) && !(state.muse_busy && pool.pool && pool.profiles.some(p => p.online === false))) {
        attempts = 0;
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
    try { await monitor(port, resolve(process.argv[3] || '.')); }
    finally { guard.close(); }
  });
}
