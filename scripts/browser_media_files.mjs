import { createReadStream, rmSync, lstatSync, linkSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const MEDIA_LIMIT = { video: 500 * 1024 * 1024, image: 50 * 1024 * 1024 };
export const MEDIA_PATH = '/v1/browser-media/';
export const MEDIA_TTL = 24 * 60 * 60 * 1000;
const CHUNK_LIMIT = 256 * 1024;
const MEDIA_FILES = /^([a-f0-9-]{36})\.(mp4|webm|png|jpg|webp|gif|partial)$/;
const TYPES = {
  mp4: 'video/mp4', webm: 'video/webm', png: 'image/png',
  jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
};

export function mediaExtension(head, kind) {
  if (kind === 'video') {
    if (head.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
    if (head.subarray(0, 4).toString('hex') === '1a45dfa3') return 'webm';
    return null;
  }
  if (head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (head.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (/^GIF8[79]a$/.test(head.toString('ascii', 0, 6))) return 'gif';
  return null;
}

export class BrowserMediaFiles {
  constructor(dir, cacheBytes = 4 * 1024 ** 3) {
    this.dir = dir;
    this.cacheBytes = cacheBytes;
    this.readers = new Map();
    this.delivered = new Set();
    this.pruning = Promise.resolve();
  }

  discard(id) {
    if (this.dir) rmSync(join(this.dir, id + '.partial'), { force: true });
  }

  async discardAsync(id) {
    if (this.dir) await rm(join(this.dir, id + '.partial'), { force: true });
  }

  async append(id, offset, data, kind) {
    if (!this.dir) throw new Error('Gateway chưa có thư mục lưu media Browser.');
    if (!Number.isSafeInteger(offset) || offset < 0 || typeof data !== 'string'
        || data.length > Math.ceil(CHUNK_LIMIT / 3) * 4) {
      throw new Error('Gói dữ liệu media không hợp lệ.');
    }
    const chunk = Buffer.from(data, 'base64');
    if (!chunk.length || chunk.length > CHUNK_LIMIT || offset + chunk.length > MEDIA_LIMIT[kind]) {
      throw new Error('Tệp media vượt giới hạn hoặc gói dữ liệu không hợp lệ.');
    }
    await mkdir(this.dir, { recursive: true });
    await appendFile(join(this.dir, id + '.partial'), chunk, { mode: 0o600 });
    return offset + chunk.length;
  }

  async finish(id, size, kind) {
    if (!this.dir || size < 100) throw new Error('Tệp media Muse rỗng hoặc không đầy đủ.');
    const path = join(this.dir, id + '.partial');
    const handle = await open(path, 'r');
    const head = Buffer.alloc(16);
    try {
      await handle.read(head, 0, head.length, 0);
    } finally {
      await handle.close();
    }
    const ext = mediaExtension(head, kind);
    if (!ext) throw new Error('Muse không trả về tệp ' + (kind === 'video' ? 'video' : 'ảnh') + ' hợp lệ.');
    const file = randomUUID() + '.' + ext;
    await rename(path, join(this.dir, file));
    // Retain a second directory entry for the exact same bytes until normal
    // eviction. A lost primary name must not cause a second Muse generation.
    if (kind === 'video') {
      try { linkSync(join(this.dir, file), join(this.dir, file + '.hold')); }
      catch (err) { console.warn('Muse cache link unavailable:', err.code); }
    }
    // A cleanup failure must not turn a successfully published clip into a failed job.
    this.pruning = this.pruning.then(() => this.prune(file)).catch(error =>
      console.error('Muse cache cleanup:', error.message));
    await this.pruning;
    return MEDIA_PATH + file;
  }

  async fromMuseDriver(driver, sources, kind) {
    if (!this.dir || typeof driver.downloadMedia !== 'function') return null;
    const blobs = [...new Set(sources)].filter(url => /^blob:https:\/\/muse\.ai\/[a-f0-9-]{36}$/i.test(url)).slice(0, 4);
    if (!blobs.length) return null;
    await mkdir(this.dir, { recursive: true });
    const staging = await mkdtemp(join(resolve(this.dir), 'driver-'));
    try {
      for (const blob of blobs) {
        const { saved } = await driver.downloadMedia([blob], staging);
        const file = saved.find(item => item.file && dirname(resolve(item.file)) === staging);
        if (!file) continue;
        const input = join(staging, basename(file.file));
        const size = (await stat(input)).size;
        if (size < 100 || size > MEDIA_LIMIT[kind]) continue;
        const id = randomUUID();
        try {
          await copyFile(input, join(this.dir, id + '.partial'));
          return await this.finish(id, size, kind);
        } catch {
          // A new assistant reply can contain both an image blob and a video blob.
        } finally {
          await this.discardAsync(id);
        }
      }
      return null;
    } finally {
      for (const entry of await readdir(staging, { withFileTypes: true })) {
        if (entry.isFile()) await rm(join(staging, entry.name), { force: true });
      }
      await rmdir(staging);
    }
  }

  async prune(currentFile) {
    const now = Date.now();
    let total = 0;
    const files = [];
    const entries = await readdir(this.dir, { withFileTypes: true });
    const names = new Set(entries.filter(item => item.isFile()).map(item => item.name));
    for (const name of names) {
      const primary = name.replace(/\.hold$/, '');
      if (!MEDIA_FILES.test(primary) || this.readers.has(primary)) continue;
      if (name !== primary && names.has(primary)) continue;
      const path = join(this.dir, primary);
      let info;
      try {
        info = await stat(join(this.dir, name));
      } catch {
        continue;
      }
      if (now - info.mtimeMs >= MEDIA_TTL && !this.readers.has(primary)) {
        await rm(path + '.hold', { force: true });
        await rm(path, { force: true });
        this.delivered.delete(primary);
      } else if (!primary.endsWith('.partial')) {
        total += info.size;
        if (primary !== currentFile) files.push({ path, name: primary, stat: info });
      }
    }
    // Evict downloaded files first. A preview range is not a completed download.
    files.sort((a, b) => Number(this.delivered.has(b.name)) - Number(this.delivered.has(a.name))
      || a.stat.mtimeMs - b.stat.mtimeMs);
    for (const { path, name, stat: info } of files) {
      if (total <= this.cacheBytes) break;
      if (this.readers.has(name)) continue;
      await rm(path + '.hold', { force: true });
      await rm(path, { force: true });
      this.delivered.delete(name);
      total -= info.size;
    }
  }

  lookup(name) {
    const ext = MEDIA_FILES.exec(name)?.[2];
    if (!this.dir || !TYPES[ext]) return null;
    const path = join(this.dir, name);
    let info;
    try {
      info = lstatSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!['mp4','webm'].includes(ext)) return null;
      try {
        const kept = lstatSync(path + '.hold');
        if (!kept.isFile() || !kept.size || Date.now() - kept.mtimeMs >= MEDIA_TTL) return null;
        linkSync(path + '.hold', path);
        info = lstatSync(path);
      } catch (restoreError) {
        if (restoreError.code === 'ENOENT') return null;
        throw restoreError;
      }
    }
    if (!info.isFile() || !info.size || Date.now() - info.mtimeMs >= MEDIA_TTL) return null;
    return { path, ext, size: info.size };
  }

  serve(name, request, response) {
    const file = this.lookup(name);
    if (!file) return false;
    const { path, ext, size } = file;
    let start = 0;
    let end = size - 1;
    const headers = {
      'Content-Type': TYPES[ext],
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
    };
    if (request.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      if (range && (range[1] || range[2])) {
        start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
      } else {
        start = size;
      }
      if (!Number.isSafeInteger(start) || start > end || start >= size) {
        response.writeHead(416, { 'Content-Range': 'bytes */' + size });
        response.end();
        return true;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = end - start + 1;
    response.writeHead(request.headers.range ? 206 : 200, headers);
    const stream = createReadStream(path, { start, end });
    this.readers.set(name, (this.readers.get(name) || 0) + 1);
    if (!request.headers.range) response.once('finish', () => this.delivered.add(name));
    response.once('close', () => {
      stream.destroy();
      const remaining = this.readers.get(name) - 1;
      if (remaining) this.readers.set(name, remaining);
      else this.readers.delete(name);
    });
    stream.on('error', () => response.destroy());
    stream.pipe(response);
    return true;
  }
}
