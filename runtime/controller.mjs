// Trusted image code. It never logs task content, authentication or process output.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = '/workspace', AUTH = '/run/auth-store';
const MAX = 16 * 1024 * 1024, FILE = 4 * 1024 * 1024, COUNT = 512;
const kind = process.env.KITCHEN_PROVIDER;
const authPaths = kind === 'codex' ? ['.codex/auth.json'] : kind === 'claude' ? ['.claude/.credentials.json'] : [];
const cleanEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0' };
function git(args) { return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'init.templateDir=', '--git-dir=/run/baseline.git', '--work-tree=/workspace', ...args], { cwd: ROOT, env: cleanEnv, timeout: 10_000, maxBuffer: MAX, stdio: ['ignore', 'pipe', 'ignore'] }); }
function safe(name) {
  if (!name || Buffer.byteLength(name) > 1024 || /[\\\x00-\x1f\x7f]/.test(name) || name.startsWith('/') || /^[a-z]:/i.test(name) || path.posix.normalize(name) !== name || name.split('/').some(x => !x || x === '.' || x === '..' || x.toLowerCase() === '.git')) throw Error('Invalid file');
  return name;
}
async function parents(root, name) {
  let current = root;
  for (const piece of name.split('/').slice(0, -1)) {
    current = path.join(current, piece);
    const st = await fs.lstat(current);
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Linked parent');
  }
}
async function input() {
  let size = 0; const chunks = [];
  for await (const chunk of process.stdin) { size += chunk.length; if (size > MAX * 1.5) throw Error('Input exceeds limit'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function stop() {
  // Freeze first, including detached/session descendants, then kill the entire task UID.
  for (let round = 0; round < 6; round++) {
    const pids = [];
    for (const name of await fs.readdir('/proc')) if (/^\d+$/.test(name)) {
      try { if (/^Uid:\s+1000\s/m.test(await fs.readFile(`/proc/${name}/status`, 'utf8'))) pids.push(Number(name)); } catch {}
    }
    if (!pids.length) return;
    for (const pid of pids) try { process.kill(pid, 'SIGSTOP'); } catch {}
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {}
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  // Zombies have no execution or file handles; Docker reaps them when the container is removed.
}
async function seed() {
  const files = await input(); if (!Array.isArray(files) || files.length > COUNT) throw Error('Bad seed');
  let total = 0; const seen = new Set();
  for (const item of files) {
    safe(item.path); const normalized = item.path.normalize('NFC').toLowerCase(); if (seen.has(normalized)) throw Error('Duplicate file'); seen.add(normalized);
    const data = Buffer.from(item.data, 'base64'); total += data.length;
    if (data.length > FILE || total > MAX || data.toString('base64') !== item.data) throw Error('Oversized file');
    const target = path.join(ROOT, item.path); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await parents(ROOT, item.path); await fs.writeFile(target, data, { flag: 'wx', mode: item.executable ? 0o755 : 0o644 });
    await fs.chown(target, 1000, 1000);
  }
  // Chown directories only; never follow a path selected by a task.
  async function own(folder) { await fs.chown(folder, 1000, 1000); for (const ent of await fs.readdir(folder, { withFileTypes: true })) if (ent.isDirectory()) await own(path.join(folder, ent.name)); }
  await own(ROOT);
  for (const folder of ['.codex', '.claude']) {
    const target = path.join('/home/cook', folder); await fs.mkdir(target, { recursive: true, mode: 0o700 }); await fs.chown(target, 1000, 1000);
  }
  execFileSync('git', ['-c', 'init.templateDir=', 'init', '--bare', '--quiet', '--initial-branch=recipe', '/run/baseline.git'], { cwd: ROOT, env: cleanEnv, timeout: 10_000, stdio: 'ignore' });
  git(['add', '--all']); git(['-c', 'user.name=Kitchen', '-c', 'user.email=kitchen@localhost', 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Source']);
  for (const file of authPaths) {
    try {
      const source = path.join(AUTH, file), info = await fs.lstat(source);
      if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) throw Error('Invalid isolated login');
      const target = path.join('/home/cook', file); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(source, target); await fs.chmod(target, 0o600); await fs.chown(target, 1000, 1000); await fs.chown(path.dirname(target), 1000, 1000);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
async function saveAuth() {
  for (const file of authPaths) {
    const source = path.join('/home/cook', file);
    try {
      await parents('/home/cook', file); const info = await fs.lstat(source);
      if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) throw Error('Invalid isolated login');
      const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const data = await input.readFile(); if (data.length > 128 * 1024) throw Error('Invalid isolated login');
        const target = path.join(AUTH, file); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await parents(AUTH, file);
        const temp = `${target}.new`; await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 }); await fs.rename(temp, target);
      } finally { await input.close(); }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
async function collect() {
  await stop();
  let entries = 0;
  async function inspect(folder, depth = 0) {
    if (depth > 32) throw Error('Output too deep');
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === '.git') continue;
      if (++entries > 4096) throw Error('Too many output entries');
      const target = path.join(folder, entry.name), info = await fs.lstat(target);
      if (info.isDirectory() && !info.isSymbolicLink()) await inspect(target, depth + 1);
      else if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw Error('Unsafe output entry');
    }
  }
  await inspect(ROOT);
  const names = [...new Set(git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean))];
  if (names.length > COUNT) throw Error('Too many output files');
  const files = []; let total = 0;
  for (const name of names) {
    safe(name); let info;
    try { info = await fs.lstat(path.join(ROOT, name)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    await parents(ROOT, name);
    if (!info.isFile() || info.nlink !== 1 || info.size > FILE) throw Error('Unsafe output file');
    const fd = await fs.open(path.join(ROOT, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const data = await fd.readFile(); total += data.length; if (total > MAX || data.length > FILE) throw Error('Output exceeds limit'); files.push({ path: name, data: data.toString('base64'), executable: !!(info.mode & 0o111) }); }
    finally { await fd.close(); }
  }
  await saveAuth(); process.stdout.write(JSON.stringify(files));
}
const operation = process.argv[2];
try {
  if (operation === 'serve') {
    const seconds = Number(process.env.KITCHEN_LIFETIME_SECONDS);
    if (!Number.isInteger(seconds) || seconds < 2 || seconds > 3900) throw Error('Invalid lifetime');
    await fs.mkdir(AUTH, { recursive: true, mode: 0o700 }); await fs.chmod(AUTH, 0o700);
    const timer = setTimeout(() => process.exit(124), seconds * 1000);
    process.on('SIGTERM', () => { clearTimeout(timer); process.exit(0); });
  } else if (operation === 'seed') await seed();
  else if (operation === 'collect') await collect();
  else if (operation === 'save-auth') { await stop(); await saveAuth(); }
  else if (operation === 'probe') {
    // Public fixture only: never inspect a real login or task payload.
    const status = await fs.readFile('/proc/self/status', 'utf8');
    process.stdout.write(JSON.stringify({ uid: process.getuid(), caps: /^CapEff:\s+(\w+)/m.exec(status)?.[1], hostHome: await fs.access('/Users').then(() => true, () => false), socket: await fs.access('/var/run/docker.sock').then(() => true, () => false) }));
  } else throw Error('Unknown runtime operation');
} catch { console.error('Isolated runtime operation failed'); process.exitCode = 1; }
