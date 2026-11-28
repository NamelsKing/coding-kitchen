import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, realpath, rm, access } from 'node:fs/promises';
// Use the built runtime whose fingerprint was verified by the normal CLI setup.
import { KitchenStore, configuredHarness } from '../dist/index.js';

if (!process.argv.includes('--allow-live')) {
  console.error('Live checks use the dedicated container profile. Build, run runtime setup/login, then use --allow-live and an optional harness name.');
  process.exitCode = 2;
} else {
  const selected = process.argv.find(arg => ['codex', 'claude', 'cursor', 'pi'].includes(arg));
  const ids = selected ? [selected] : ['codex', 'claude', 'cursor', 'pi'];
  const state = process.env.CODING_KITCHEN_HOME ?? join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'coding-kitchen');
  await access(join(state,'identity.seed'));
  const store = new KitchenStore(state); await store.open(false);
  const parent=join(tmpdir(),'kitchen-live');await mkdir(parent,{recursive:true,mode:0o700});
  const workspace=await realpath(await mkdtemp(join(parent,'probe-')));
  try {
  for (const id of ids) {
    try {
      const harness = await configuredHarness(id as 'codex' | 'claude' | 'cursor' | 'pi',store,(await store.settings())?.execution);
      const expected = `KITCHEN_READY_${id.toUpperCase()}`;
      const result = await harness.run({
        cwd: workspace, timeoutMs: 60_000,
        prompt: `Reply with exactly ${expected}. Do not read or change files, invoke tools, run commands or access the network. This is a transport smoke test.`,
        onEvent: () => {},
      });
      const passed = result.completed && result.text.trim() === expected;
      console.log(JSON.stringify({ harness: id, passed, stopReason: result.stopReason, answer: result.text.trim() }));
      if (!passed) process.exitCode = 1;
    } catch (error) {
      console.log(JSON.stringify({ harness: id, passed: false, error: (error as Error).message }));
      process.exitCode = 1;
    }
  }
  } finally { await store.close(); await rm(workspace,{recursive:true,force:true}); }
}
