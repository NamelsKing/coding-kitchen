import { defaultHarness } from '../src/harness.js';

if (!process.argv.includes('--allow-live')) {
  console.error('Live checks use your existing CLI sign-in. Run with --allow-live and an optional harness name.');
  process.exitCode = 2;
} else {
  const selected = process.argv.find(arg => ['codex', 'claude', 'cursor', 'pi'].includes(arg));
  const ids = selected ? [selected] : ['codex', 'claude', 'cursor', 'pi'];
  for (const id of ids) {
    try {
      const harness = await defaultHarness(id as 'codex' | 'claude' | 'cursor' | 'pi');
      const expected = `KITCHEN_READY_${id.toUpperCase()}`;
      const result = await harness.run({
        cwd: process.cwd(), timeoutMs: 60_000,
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
}
