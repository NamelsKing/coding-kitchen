import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { KitchenStore } from './store.js';
import type { Task } from './tasks.js';
import { readArtifact, type VerifiedArtifact } from './artifacts.js';
import { committedSnapshot } from './workspace.js';
import { ProjectSources, projectSourceKey } from './project-sources.js';
import { createRecipeWorktree, createSnapshotRecipeWorktree, type RecipeWorktree } from './recipe-worktree.js';

function sameFiles(a: VerifiedArtifact, b: VerifiedArtifact): boolean {
  return a.manifest.files.length === b.manifest.files.length && a.manifest.files.every(file => {
    const other = b.manifest.files.find(f => f.path === file.path);
    return other && (file.mode & 0o111) === (other.mode & 0o111) && a.files.get(file.path)!.equals(b.files.get(file.path)!);
  });
}
/** Peer data never selects a host path or a fetch URL. Only independently matching local source can bind a checkout. */
export async function routedRecipeBase(store: KitchenStore, task: Task, snapshot: Buffer, parent: string): Promise<{ tree: RecipeWorktree; repository?: string; registration?: string }> {
  const source = await readArtifact(snapshot, { taskId: task.id, baseCommit: task.baseCommit! });
  if (source.patch.length || source.manifest.deleted.length) throw new Error('Routed source must be a complete committed snapshot');
  const sources = new ProjectSources(store), registered = (await sources.list()).find(p => p.id === task.projectId);
  let matching: Awaited<ReturnType<ProjectSources['sync']>> | undefined;
  if (registered) {
    try {
      const lease = await sources.sync(registered.id);
      try {
        if (projectSourceKey(lease.project) === projectSourceKey(registered) && lease.base === task.baseCommit && sameFiles(source, await readArtifact((await committedSnapshot(lease.repository, lease.base, task.id)).bytes, { taskId: task.id, baseCommit: task.baseCommit! }))) matching = lease;
      } finally { if (!matching) await lease.release(); }
    } catch { /* An unavailable or different local base never substitutes for the verified received source. */ }
  }
  const directory = join(parent, `recipe-${randomUUID()}`);
  try {
    try {
      if (matching) return { tree: await createRecipeWorktree(directory, matching.repository, snapshot, task.id, task.baseCommit!), repository: matching.project.directory, registration: projectSourceKey(matching.project) };
      return { tree: await createSnapshotRecipeWorktree(directory, snapshot, task.id, task.baseCommit!) };
    } finally { await matching?.release(); }
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
