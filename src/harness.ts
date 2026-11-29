import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { TASK_SCOPE } from './task-context.js';
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION,
  type RequestPermissionRequest, type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';

export type HarnessId = 'codex' | 'claude' | 'cursor' | 'pi' | 'custom';
export interface AllowanceWindow { label: string; usedPercent: number; resetsAt: string | null; minutes: number | null }
export interface Allowance {
  source: 'snapshot' | 'observed' | 'manual' | 'unknown';
  observedAt: string; windows: AllowanceWindow[]; note: string;
  credits?: { balance: string | null; hasCredits: boolean; unlimited: boolean };
}
export function unknownAllowance(note = 'This harness does not expose an idle allowance reader.'): Allowance {
  return { source: 'unknown', observedAt: new Date().toISOString(), windows: [], note };
}
export function remainingPercent(allowance: Allowance): number | null {
  if (!allowance.windows.length) return null;
  const values = allowance.windows.map(window => window.usedPercent);
  if (values.some(value => !Number.isFinite(value) || value < 0 || value > 100)) return null;
  return Math.max(0, 100 - Math.max(...values));
}
export interface HarnessEvent { type: 'text' | 'tool' | 'permission'; text: string }
export interface HarnessTask {
  prompt: string; cwd: string; signal?: AbortSignal; timeoutMs?: number;
  onEvent(event: HarnessEvent): void;
  onPermission?(request: RequestPermissionRequest): Promise<string | null>;
}
export interface HarnessResult { text: string; stopReason: string; completed: boolean }
export interface Harness {
  readonly id: HarnessId;
  readonly executionReady?: boolean;
  readonly executionNote?: string;
  run(task: HarnessTask): Promise<HarnessResult>;
  allowance(): Promise<Allowance>;
}
export interface AcpCommand {
  command: string; args: string[]; env?: Record<string, string>;
}
/** Supplied by trusted local isolation code, never by a peer or task prompt. */
export interface ManagedSandbox {
  child: ChildProcessWithoutNullStreams;
  cwd: string;
  /** Stop all guest processes, export verified files, then remove the runtime. */
  close(): Promise<void>;
}
export type SandboxLauncher = (command: AcpCommand, workspace: string, timeoutMs: number, signal: AbortSignal) => ChildProcessWithoutNullStreams | ManagedSandbox | Promise<ManagedSandbox>;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export function terminalText(text: string): string {
  // Remote output must never become terminal control sequences or hyperlinks.
  return text.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

export class AcpHarness implements Harness {
  constructor(readonly id: HarnessId, private config: AcpCommand, private readAllowance?: () => Promise<Allowance>, private launcher?: SandboxLauncher) {}
  get executionReady(): boolean { return !!this.launcher; }
  async allowance(): Promise<Allowance> { return this.readAllowance ? this.readAllowance() : unknownAllowance(); }

  async run(task: HarnessTask): Promise<HarnessResult> {
    if (!this.launcher) throw new Error('Execution disabled: configure and verify an OS isolation backend and cook project policy first. A working directory or system prompt is not a sandbox.');
    if (!isAbsolute(task.cwd)) throw new Error('Harness workspace must be an absolute path');
    if (Buffer.byteLength(task.prompt) > 128 * 1024) throw new Error('Task prompt exceeds size limit');
    task.signal?.throwIfAborted();
    const timeoutMs = task.timeoutMs ?? 15 * 60_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60 * 60_000) throw new Error('Task timeout must be finite and at most one hour');
    const controller = new AbortController();
    const signal = task.signal ? AbortSignal.any([task.signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error('Harness task timed out')), timeoutMs);
    let sandbox: ChildProcessWithoutNullStreams | ManagedSandbox;
    try { sandbox = await this.launcher(this.config, task.cwd, timeoutMs, signal); }
    catch { clearTimeout(timer); throw new Error('Isolated runtime could not start'); }
    const managed = 'child' in sandbox ? sandbox : undefined;
    const child = managed?.child ?? sandbox as ChildProcessWithoutNullStreams;
    let text = '', outputBytes = 0;
    let failure: Error | undefined;
    const die = (error: Error): void => { failure ??= error; controller.abort(error); };
    child.on('error', error => die(error));
    // Drain diagnostics without retaining provider login codes, secrets or transcripts.
    child.stderr.resume();
    const app = client({ name: 'coding-kitchen' });
    app.onNotification(methods.client.session.update, ({ params }) => {
      const update = params.update;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        const chunk = terminalText(update.content.text);
        outputBytes += Buffer.byteLength(chunk);
        if (outputBytes > MAX_OUTPUT_BYTES) { die(new Error('Harness output exceeds limit')); return; }
        text += chunk; task.onEvent({ type: 'text', text: chunk });
      } else if (update.sessionUpdate === 'tool_call') {
        task.onEvent({ type: 'tool', text: terminalText(update.title).slice(0, 240) });
      }
      // Reasoning, authentication, model config and arbitrary extension payloads are not relayed.
    });
    app.onRequest(methods.client.session.requestPermission, async ({ params }): Promise<RequestPermissionResponse> => {
      task.onEvent({ type: 'permission', text: terminalText(params.toolCall.title ?? 'Local tool permission required').slice(0, 240) });
      const chosen = await task.onPermission?.(params) ?? null;
      const option = params.options.find(item => item.optionId === chosen);
      // Remote tasks cannot install durable permission changes on the cook's machine.
      if (!option || !['allow_once', 'reject_once'].includes(option.kind)) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId: option.optionId } };
    });
    const connection = app.connect(ndJsonStream(
      Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      { maxMessageBytes: MAX_OUTPUT_BYTES },
    ));
    const stop = (): void => {
      connection.close(failure ?? new Error('Task cancelled'));
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch { /* Child may already have exited. */ }
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) stop();
      const init = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'coding-kitchen', version: '0.1.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('Harness ACP version is incompatible');
      const session = await connection.agent.request(methods.agent.session.new, {
        cwd: managed?.cwd ?? task.cwd, mcpServers: [], systemPrompt: { mode: 'append', content: [{ type: 'text', text: TASK_SCOPE }] },
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      const result = await connection.agent.request(methods.agent.session.prompt, {
        sessionId: session.sessionId, prompt: [{ type: 'text', text: task.prompt }],
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      signal.throwIfAborted();
      return { text, stopReason: result.stopReason, completed: result.stopReason === 'end_turn' };
    } catch (error) {
      if (failure) throw failure;
      if (signal.aborted) throw new Error(controller.signal.aborted ? 'Harness task timed out' : 'Harness task cancelled');
      throw new Error(`Harness ${this.id} failed inside its isolated runtime`);
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', stop); stop();
      await new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
        const killer = setTimeout(() => {
          try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
          resolve();
        }, 1000);
        child.once('exit', () => { clearTimeout(killer); resolve(); });
      });
      // Killing docker-exec alone does not stop the guest. This must finish before
      // TaskEngine collects a result or a portable handoff.
      await managed?.close();
    }
  }
}

export async function findExecutable(name: string): Promise<string | null> {
  for (const folder of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    const candidate = join(folder, name);
    try { await access(candidate, constants.X_OK); return candidate; } catch {}
  }
  return null;
}

function packageBin(name: string, binary: string): string {
  const require = createRequire(import.meta.url);
  let path: string;
  try { path = require.resolve(`${name}/package.json`); }
  catch { path = join(dirname(require.resolve(name)), '..', 'package.json'); }
  return join(dirname(path), binary);
}

export async function defaultHarness(id: Exclude<HarnessId, 'custom'>): Promise<AcpHarness> {
  if (id === 'codex') {
    const binary = await findExecutable('codex');
    if (!binary) throw new Error('Codex CLI is not installed or not on PATH');
    return new AcpHarness(id, { command: process.execPath, args: [packageBin('@agentclientprotocol/codex-acp', 'dist/index.js')], env: { CODEX_PATH: binary, INITIAL_AGENT_MODE: 'workspace-write' } }, async () => (await import('./allowance.js')).readCodexAllowance(binary));
  }
  if (id === 'claude') {
    const binary = await findExecutable('claude');
    if (!binary) throw new Error('Claude Code CLI is not installed or not on PATH');
    return new AcpHarness(id, { command: process.execPath, args: [packageBin('@agentclientprotocol/claude-agent-acp', 'dist/index.js')], env: { CLAUDE_CODE_EXECUTABLE: binary } });
  }
  if (id === 'cursor') {
    const binary = await findExecutable('agent') ?? await findExecutable('cursor-agent');
    if (!binary) throw new Error('Cursor CLI is not installed or not on PATH');
    return new AcpHarness(id, { command: binary, args: ['acp'] });
  }
  const binary = await findExecutable('pi-acp');
  if (!binary) throw new Error('Install Pi and its pi-acp bridge before selecting the Pi cook');
  return new AcpHarness(id, { command: binary, args: [] });
}
