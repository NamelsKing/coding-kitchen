import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import tar from 'tar-stream';
import { z } from 'zod';
import { safeRelativePath, validateNames, readArchiveEntries, MAX_ARTIFACT_BYTES, MAX_FILE_BYTES, MAX_ARTIFACT_FILES, type ChangeFile } from './artifacts.js';
const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const Manifest = z.object({ version: z.literal(2), kind: z.literal('files'), taskId: z.string().uuid(), comment: z.string().max(32_768),
  files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative().max(MAX_FILE_BYTES), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.union([z.literal(0o644), z.literal(0o755)]) }).strict()).max(MAX_ARTIFACT_FILES) }).strict();
export interface FilesArtifact { manifest: z.infer<typeof Manifest>; files: ReadonlyMap<string, Buffer>; sha256: string }
export async function packFiles(taskId: string, comment: string, files: ChangeFile[]): Promise<Buffer> {
  const manifest = Manifest.parse({ version: 2, kind: 'files', taskId, comment: comment.slice(0, 32_768), files: files.map(file => ({
    path: safeRelativePath(file.path), size: file.bytes.length, sha256: sha(file.bytes), mode: file.executable ? 0o755 : 0o644 })) });
  validateNames({ files: manifest.files, deleted: [] });
  if (manifest.files.reduce((n, f) => n + f.size, 0) > MAX_ARTIFACT_BYTES - (files.length + 3) * 1024 - 65_536) throw new Error('Files exceed total artifact limit');
  const pack = tar.pack(), chunks: Buffer[] = []; let size = 0;
  const result = new Promise<Buffer>((resolve, reject) => {
    pack.on('data', (chunk: unknown) => { if (!Buffer.isBuffer(chunk)) { pack.destroy(new Error('Unexpected archive data')); return; } size += chunk.length; if (size > MAX_ARTIFACT_BYTES) { pack.destroy(new Error('Files archive exceeds limit')); return; } chunks.push(chunk); });
    pack.on('end', () => resolve(Buffer.concat(chunks))); pack.on('error', reject);
  });
  const entry = (name: string, bytes: Buffer, mode = 0o644): void => { pack.entry({ name, size: bytes.length, type: 'file', mode, mtime: new Date(0), uid: 0, gid: 0 }, bytes); };
  entry('manifest.json', Buffer.from(JSON.stringify(manifest)));
  for (const file of files) entry(`files/${file.path}`, file.bytes, file.executable ? 0o755 : 0o644);
  pack.finalize(); return result;
}
export async function readFilesArtifact(bytes: Buffer, taskId: string): Promise<FilesArtifact> {
  const entries = await readArchiveEntries(bytes), raw = entries.get('manifest.json');
  if (!raw) throw new Error('Files manifest missing');
  const manifest = Manifest.parse(JSON.parse(raw.toString('utf8')));
  if (manifest.taskId !== taskId) throw new Error('Files artifact belongs to another task');
  validateNames({ files: manifest.files, deleted: [] });
  const files = new Map<string, Buffer>();
  for (const file of manifest.files) {
    const data = entries.get(`files/${file.path}`);
    if (!data || data.length !== file.size || sha(data) !== file.sha256) throw new Error('Files artifact checksum mismatch');
    files.set(file.path, data);
  }
  if (entries.size !== files.size + 1) throw new Error('Files archive contains unlisted entries');
  return { manifest, files, sha256: sha(bytes) };
}
export async function stageFiles(artifact: FilesArtifact, directory: string): Promise<void> {
  await mkdir(directory, { recursive: false, mode: 0o700 });
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest, null, 2), { flag: 'wx', mode: 0o600 });
  for (const [name, content] of artifact.files) {
    const target = join(directory, 'files', safeRelativePath(name)); await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { flag: 'wx', mode: 0o600 });
  }
}
export async function collectFiles(directory: string, taskId: string, comment: string, allowEmpty = false): Promise<Buffer> {
  const files: ChangeFile[] = []; let total = 0;
  async function walk(relative = '', depth = 0): Promise<void> {
    if (depth > 32) throw new Error('Output directory nesting exceeds limit');
    for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
      const name = safeRelativePath(relative ? `${relative}/${entry.name}` : entry.name), path = join(directory, name), info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error('Output links are forbidden');
      if (info.isDirectory()) { await walk(name, depth + 1); continue; }
      if (!info.isFile() || info.size > MAX_FILE_BYTES || files.length >= MAX_ARTIFACT_FILES) throw new Error('Unsupported or excessive output file');
      total += info.size; if (total > MAX_ARTIFACT_BYTES - 600_000) throw new Error('Files exceed total artifact limit');
      files.push({ path: name, bytes: await readFile(path), executable: !!(info.mode & 0o111) });
    }
  }
  await walk(); if (!files.length && !allowEmpty) throw new Error('Files task produced no output files');
  return packFiles(taskId, comment, files);
}
export async function createFilesWorkspace(directory: string, taskId: string, checkpoint?: Buffer): Promise<void> {
  await mkdir(directory, { recursive: false, mode: 0o700 });
  if (!checkpoint) return;
  const artifact = await readFilesArtifact(checkpoint, taskId);
  for (const file of artifact.manifest.files) {
    const target = join(directory, file.path); await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, artifact.files.get(file.path)!, { flag: 'wx', mode: file.mode });
  }
}
