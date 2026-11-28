import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import tar from 'tar-stream';
import { z } from 'zod';

export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_ARTIFACT_FILES = 512;
const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Manifest = z.object({
  version: z.literal(1),
  taskId: z.string().uuid(),
  baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  comment: z.string().max(32_768),
  patch: z.object({ size: z.number().int().nonnegative().max(MAX_FILE_BYTES), sha256: Hash }).strict(),
  files: z.array(z.object({
    path: z.string(), size: z.number().int().nonnegative().max(MAX_FILE_BYTES),
    sha256: Hash, mode: z.union([z.literal(0o644), z.literal(0o755)]),
  }).strict()).max(MAX_ARTIFACT_FILES),
  deleted: z.array(z.string()).max(MAX_ARTIFACT_FILES),
}).strict();
export type ArtifactManifest = z.infer<typeof Manifest>;
export interface ChangeFile { path: string; bytes: Buffer; executable?: boolean }
export interface PackedChanges {
  taskId: string; baseCommit: string; comment: string; patch: Buffer;
  files: ChangeFile[]; deleted?: string[];
}
export interface VerifiedArtifact {
  manifest: ArtifactManifest;
  patch: Buffer;
  files: ReadonlyMap<string, Buffer>;
  sha256: string;
}

export function safeRelativePath(name: string): string {
  if (!name || Buffer.byteLength(name) > 1024 || /[\\\x00-\x1f\x7f]/.test(name) ||
      name.startsWith('/') || /^[a-zA-Z]:/.test(name) || posix.normalize(name) !== name ||
      name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Unsafe archive path');
  }
  return name;
}

export async function packChanges(changes: PackedChanges): Promise<Buffer> {
  const files = changes.files.map(file => ({
    path: safeRelativePath(file.path), size: file.bytes.length, sha256: sha(file.bytes),
    mode: file.executable ? 0o755 as const : 0o644 as const,
  }));
  const manifest = Manifest.parse({
    version: 1, taskId: changes.taskId, baseCommit: changes.baseCommit, comment: changes.comment,
    patch: { size: changes.patch.length, sha256: sha(changes.patch) }, files,
    deleted: (changes.deleted ?? []).map(safeRelativePath),
  });
  validateNames(manifest);
  if (changes.patch.length + files.reduce((sum, file) => sum + file.size, 0) > MAX_ARTIFACT_BYTES - (files.length + 3) * 1024 - 65_536) throw new Error('Artifact exceeds total size limit');
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  let size = 0;
  const result = new Promise<Buffer>((resolve, reject) => {
    pack.on('data', (chunk: unknown) => {
      if (!Buffer.isBuffer(chunk)) { pack.destroy(new Error('Unexpected archive stream data')); return; }
      size += chunk.length;
      if (size > MAX_ARTIFACT_BYTES) { pack.destroy(new Error('Artifact exceeds size limit')); return; }
      chunks.push(chunk);
    });
    pack.on('end', () => resolve(Buffer.concat(chunks)));
    pack.on('error', reject);
  });
  const entry = (name: string, data: Buffer, mode = 0o644): void => {
    pack.entry({ name, size: data.length, mode, mtime: new Date(0), uid: 0, gid: 0, type: 'file' }, data);
  };
  entry('manifest.json', Buffer.from(JSON.stringify(manifest)));
  entry('changes.patch', changes.patch);
  for (const file of changes.files) entry(`files/${file.path}`, file.bytes, file.executable ? 0o755 : 0o644);
  pack.finalize();
  return result;
}

export function validateNames(manifest: { files: readonly { path: string }[]; deleted: readonly string[] }): void {
  const paths = new Set<string>();
  for (const path of [...manifest.files.map(file => file.path), ...manifest.deleted]) {
    safeRelativePath(path);
    const insensitive = path.normalize('NFC').toLowerCase();
    if (paths.has(insensitive)) throw new Error('Duplicate or conflicting artifact path');
    paths.add(insensitive);
  }
  // A file cannot also be the parent directory of another file.
  for (const path of paths) {
    const parts = path.split('/');
    parts.pop();
    while (parts.length) {
      if (paths.has(parts.join('/'))) throw new Error('Conflicting file and directory paths');
      parts.pop();
    }
  }
}

export async function readArchiveEntries(bytes: Buffer): Promise<Map<string, Buffer>> {
  if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error('Artifact exceeds size limit');
  const entries = new Map<string, Buffer>();
  const extractor = tar.extract();
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    extractor.on('entry', (header, stream, next) => {
      try {
        safeRelativePath(header.name);
        if (header.type !== 'file') throw new Error('Archive links, directories and devices are forbidden');
        if (entries.has(header.name) || entries.size >= MAX_ARTIFACT_FILES + 2) throw new Error('Duplicate or excessive archive entries');
        if ((header.size ?? 0) > MAX_FILE_BYTES) throw new Error('Archive file exceeds size limit');
        const chunks: Buffer[] = [];
        let length = 0;
        stream.on('data', (chunk: unknown) => {
          if (!Buffer.isBuffer(chunk)) { extractor.destroy(new Error('Unexpected archive stream data')); return; }
          length += chunk.length; total += chunk.length;
          if (length > MAX_FILE_BYTES || total > MAX_ARTIFACT_BYTES) {
            extractor.destroy(new Error('Expanded archive exceeds size limit')); return;
          }
          chunks.push(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => { entries.set(header.name, Buffer.concat(chunks)); next(); });
        stream.resume();
      } catch (error) { stream.resume(); extractor.destroy(error as Error); }
    });
    extractor.on('error', reject);
    extractor.on('finish', resolve);
    extractor.end(bytes);
  });
  return entries;
}

export async function readArtifact(bytes: Buffer, expected: { taskId: string; baseCommit: string }): Promise<VerifiedArtifact> {
  const entries = await readArchiveEntries(bytes);
  const manifestBytes = entries.get('manifest.json');
  const patch = entries.get('changes.patch');
  if (!manifestBytes || !patch) throw new Error('Artifact manifest or patch is missing');
  const manifest = Manifest.parse(JSON.parse(manifestBytes.toString('utf8')));
  if (manifest.taskId !== expected.taskId || manifest.baseCommit !== expected.baseCommit) throw new Error('Artifact does not match the requested task and base');
  validateNames(manifest);
  if (patch.length !== manifest.patch.size || sha(patch) !== manifest.patch.sha256) throw new Error('Patch checksum mismatch');
  const files = new Map<string, Buffer>();
  for (const file of manifest.files) {
    const content = entries.get(`files/${file.path}`);
    if (!content || content.length !== file.size || sha(content) !== file.sha256) throw new Error('Artifact file checksum mismatch');
    files.set(file.path, content);
  }
  if (entries.size !== manifest.files.length + 2) throw new Error('Archive contains unlisted entries');
  return { manifest, patch, files, sha256: sha(bytes) };
}

/** Writes only into a newly-created staging directory, never into a user checkout. */
export async function stageArtifact(artifact: VerifiedArtifact, directory: string): Promise<void> {
  await mkdir(directory, { recursive: false, mode: 0o700 });
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest, null, 2), { flag: 'wx', mode: 0o600 });
  await writeFile(join(directory, 'changes.patch'), artifact.patch, { flag: 'wx', mode: 0o600 });
  const filesRoot = join(directory, 'files');
  await mkdir(filesRoot, { mode: 0o700 });
  for (const [name, content] of artifact.files) {
    safeRelativePath(name);
    const target = join(filesRoot, name);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { flag: 'wx', mode: 0o600 });
  }
}
