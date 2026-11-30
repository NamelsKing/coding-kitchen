import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Task } from './tasks.js';
import { readArtifact } from './artifacts.js';
import { readFilesArtifact } from './files.js';
import { recipeChanges } from './recipe-worktree.js';
/** Explicit local export only. Never unpacks or applies remote files into a project. */
export async function exportTaskResult(task: Task, directory: string): Promise<void> {
  if (task.state !== 'done') throw new Error('Task has no completed result');
  let result: { name: string; bytes: Buffer } | undefined;
  if (task.kind !== 'question') {
    if (!task.resultPath) throw new Error('Task has no verified result artifact');
    const bytes = await readFile(task.resultPath);
    if (task.kind === 'files') { await readFilesArtifact(bytes, task.id); result = { name: 'files.tar', bytes }; }
    else {
      if (!task.baseCommit) throw new Error('Code task has no committed base');
      const verified = task.recipeWorktree && task.application?.state === 'applied'
        ? await recipeChanges(task.recipeWorktree, task.id, task.recipeWorktree.sourceBase ?? task.recipeWorktree.base)
        : await readArtifact(bytes, { taskId: task.id, baseCommit: task.baseCommit });
      result = { name: 'changes.patch', bytes: verified.patch };
    }
  }
  await mkdir(directory, { recursive: false, mode: 0o700 });
  await writeFile(join(directory, 'response.txt'), task.text, { flag: 'wx', mode: 0o600 });
  if (result) await writeFile(join(directory, result.name), result.bytes, { flag: 'wx', mode: 0o600 });
}
