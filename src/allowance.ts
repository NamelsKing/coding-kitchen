import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { unknownAllowance, type Allowance, type AllowanceWindow } from './harness.js';

const Window = z.object({ usedPercent: z.number().min(0).max(100),
  windowDurationMins: z.number().positive().nullish(), resetsAt: z.number().nonnegative().nullish() });
const Credits = z.object({ balance: z.string().nullable(), hasCredits: z.boolean(), unlimited: z.boolean() });
const Limits = z.object({ primary: Window.nullish(), secondary: Window.nullish(), credits: Credits.nullish() });

/** Uses only the documented account/rateLimits/read fields. Never session-token estimates. */
export function parseCodexAllowance(raw: unknown): Allowance {
  const result = z.object({ rateLimits: Limits.nullish(), rateLimitsByLimitId: z.record(z.string(), Limits).nullish() }).parse(raw);
  const windows: AllowanceWindow[] = [];
  const add = (prefix: string, limits: z.infer<typeof Limits>): void => {
    for (const kind of ['primary', 'secondary'] as const) {
      const value = limits[kind];
      if (value) windows.push({ label: `${prefix}${kind}`, usedPercent: value.usedPercent,
        minutes: value.windowDurationMins ?? null, resetsAt: value.resetsAt == null ? null : new Date(value.resetsAt * 1000).toISOString() });
    }
  };
  if (result.rateLimitsByLimitId && Object.keys(result.rateLimitsByLimitId).length) {
    for (const [name, limits] of Object.entries(result.rateLimitsByLimitId)) add(`${name}:`, limits);
  } else if (result.rateLimits) add('', result.rateLimits);
  const credits = result.rateLimits?.credits;
  if (!windows.length && !credits) return unknownAllowance('Codex returned no allowance windows for this account.');
  return { source: 'snapshot', observedAt: new Date().toISOString(), windows, ...(credits ? { credits } : {}), note: 'Codex account/rateLimits/read; credits are not converted to percentages.' };
}

/** Starts an idle local app-server, reads quota and exits; no model turn or credentials are read. */
export async function readCodexAllowance(command = 'codex', args = ['app-server', '--listen', 'stdio://']): Promise<Allowance> {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  const lines = createInterface({ input: child.stdout });
  let bytes = 0;
  child.stderr.on('data', () => {});
  try {
    return await new Promise<Allowance>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Allowance read timed out')), 12_000);
      const finish = (value?: Allowance, error?: Error): void => { clearTimeout(timer); error ? reject(error) : resolve(value!); };
      child.once('error', error => finish(undefined, error));
      child.once('exit', () => finish(undefined, new Error('Allowance reader exited before a response')));
      const send = (message: unknown): void => { child.stdin.write(`${JSON.stringify(message)}\n`); };
      lines.on('line', line => {
        bytes += Buffer.byteLength(line);
        if (bytes > 1024 * 1024) { finish(undefined, new Error('Allowance response exceeds limit')); return; }
        try {
          const message = JSON.parse(line) as { id?: number; error?: { message?: string }; result?: unknown };
          if (message.id === 1) {
            if (message.error) throw new Error('Codex allowance initialization failed');
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'account/rateLimits/read', params: {} });
          } else if (message.id === 2) {
            if (message.error) throw new Error('Codex account allowance is unavailable');
            finish(parseCodexAllowance(message.result));
          }
        } catch (error) { finish(undefined, error as Error); }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'coding-kitchen', version: '0.1.0' }, capabilities: {} } });
    });
  } catch (error) { return unknownAllowance((error as Error).message); }
  finally { lines.close(); child.stdin.destroy(); child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 1000); timer.unref(); child.once('exit', () => clearTimeout(timer)); }
}
