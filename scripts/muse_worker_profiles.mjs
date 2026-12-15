import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const workers = ['1234', '1231', 'a', '1232', '1233'];

// Only emit numeric directory suffixes. A paired profile can be busy or
// recovering while still online. Opening another copy won't help in that case.
export function missingWorkers(cache, profiles, recovery = false) {
  const result = [];
  const names = recovery ? new Set(profiles.map(p => p.name)) : workers;
  for (const name of names) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const matchesName = profiles.filter(p => p.name === name);
    if (recovery && matchesName.length !== 1) continue;
    if (recovery && matchesName[0].online !== false) continue;
    if (matchesName.some(p => p.online)) continue;
    const matches = Object.entries(cache).filter(([folder, profile]) =>
      /^Profile [0-9]+$/.test(folder) && profile.name === name);
    if (matches.length === 1) result.push(matches[0][0].slice(8));
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file = join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data', 'Local State');
  const cache = JSON.parse(readFileSync(file, 'utf8')).profile.info_cache;
  const port = Number(process.env.MUSE_BROWSER_PORT || 18787);
  let profiles = [];
  const recovery = process.env.MUSE_RECOVER_ONLY === '1';
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/admin/chrome-profiles', {
      headers: { Authorization: 'Bearer ' + process.env.MUSE_BROWSER_KEY },
      redirect: 'error', signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error('Gateway HTTP ' + res.status);
    const data = await res.json();
    if (recovery && !data.pool) process.exit(0);
    profiles = data.profiles;
    // A manual launch must also select Muse in already-running profiles.
    // Keep this separate from the offline list: never spawn a second copy
    // on a failed activation request. Scheduled recovery stays in background.
    if (!recovery && profiles.length) {
      try {
        const open = await fetch('http://127.0.0.1:' + port + '/admin/chrome-profiles/open', {
          method: 'POST', body: '{}', redirect: 'error', signal: AbortSignal.timeout(4000),
          headers: { Authorization: 'Bearer ' + process.env.MUSE_BROWSER_KEY, 'Content-Type': 'application/json' },
        });
        if (!open.ok) throw new Error('HTTP ' + open.status);
      } catch { console.error('Could not activate existing Muse tabs. Check gateway version.'); }
    }
  } catch {
    console.error('Cannot verify existing profiles. Start the Studio gateway with its configured environment first.');
    process.exit(1);
  }
  for (const number of missingWorkers(cache, profiles, true)) console.log(number);
}
