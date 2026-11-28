import { lstat, readdir, open, readFile, realpath, mkdir, writeFile, rm, rename, mkdtemp } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, dirname } from 'node:path';
import { z } from 'zod';
import { MAX_ARTIFACT_BYTES, MAX_ARTIFACT_FILES, MAX_FILE_BYTES, safeRelativePath, validateNames } from './artifacts.js';

export const RuntimeFiles = z.array(z.object({ path: z.string(), data: z.string().max(Math.ceil(MAX_FILE_BYTES / 3) * 4), executable: z.boolean() }).strict()).max(MAX_ARTIFACT_FILES);
export type RuntimeFile = z.infer<typeof RuntimeFiles>[number];
export function validateRuntimeFiles(raw: unknown): RuntimeFile[] {
  const files = RuntimeFiles.parse(raw); validateNames({ files, deleted: [] });
  let total = 0;
  for (const file of files) {
    safeRelativePath(file.path);
    const bytes = Buffer.from(file.data, 'base64');
    if (bytes.toString('base64') !== file.data || bytes.length > MAX_FILE_BYTES) throw new Error('Invalid runtime file encoding');
    total += bytes.length;
  }
  if (total > MAX_ARTIFACT_BYTES) throw new Error('Runtime files exceed limit');
  return files;
}
export async function readRuntimeFiles(root: string): Promise<RuntimeFile[]> {
  if (await realpath(root) !== root) throw new Error('Runtime workspace must be canonical');
  const files: RuntimeFile[] = []; let total = 0, entries = 0;
  async function visit(folder: string, prefix = ''): Promise<void> {
    for (const item of await readdir(folder, { withFileTypes: true })) {
      if (item.name.toLowerCase() === '.git') {
        // A normal checkout/worktree must never be replaced by a runtime export.
        // Only our own pointer to separate task metadata is allowed as input.
        const stat=await lstat(join(folder,item.name));
        if(prefix || !stat.isFile() || stat.nlink!==1 || stat.size>4096 || await readFile(join(folder,item.name),'utf8')!==`gitdir: ${root}-metadata.git\n`) throw new Error('Pass a private copied task workspace, not a Git checkout');
        continue;
      }
      if (++entries > 4096) throw new Error('Too many workspace entries');
      const path = safeRelativePath(`${prefix}${item.name}`), absolute = join(root, path);
      const stat = await lstat(absolute);
      if (stat.isDirectory() && !stat.isSymbolicLink()) { await visit(absolute, `${path}/`); continue; }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES || files.length >= MAX_ARTIFACT_FILES) throw new Error('Unsupported workspace file');
      const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const check = await handle.stat();
        if (!check.isFile() || check.ino !== stat.ino || check.dev !== stat.dev || check.nlink !== 1 || check.size > MAX_FILE_BYTES) throw new Error('Workspace changed while reading');
        const data = await handle.readFile(); total += data.length;
        if (total > MAX_ARTIFACT_BYTES || data.length > MAX_FILE_BYTES) throw new Error('Workspace exceeds limit');
        files.push({ path, data: data.toString('base64'), executable: !!(check.mode & 0o111) });
      } finally { await handle.close(); }
    }
  }
  await visit(root); return validateRuntimeFiles(files);
}
/** Runtime output goes only into the app's private task tree, never a user's repo. */
export async function replaceRuntimeFiles(root: string, raw: unknown): Promise<void> {
  const files = validateRuntimeFiles(raw);
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw new Error('Invalid task workspace');
  const temporary = await mkdtemp(join(dirname(root), 'runtime-export-'));
  const old = `${temporary}-old`;
  try {
    for (const file of files) {
      const path = join(temporary, file.path); await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
    }
    await rename(root, old);
    try { await rename(temporary, root); } catch (error) { await rename(old, root); throw error; }
  } finally { await rm(temporary, { recursive: true, force: true }); await rm(old, { recursive: true, force: true }); }
}
