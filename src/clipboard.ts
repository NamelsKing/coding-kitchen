import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { findExecutable } from './harness.js';
const execute = promisify(execFile);
/** Read only on an explicit local Paste action; never during discovery/startup. */
export async function readText(): Promise<string> {
  const choices = process.platform === 'darwin' ? [['pbpaste']] : process.platform === 'win32'
    ? [['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw']]
    : [['wl-paste', '--no-newline'], ['xclip', '-selection', 'clipboard', '-o']];
  for (const [name, ...args] of choices) {
    const binary = await findExecutable(name!); if (!binary) continue;
    try {
      return (await execute(binary, args, { encoding: 'utf8', timeout: 3000, maxBuffer: 128 * 1024 })).stdout;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Clipboard exceeds the 128 KiB input limit.');
      throw new Error('Clipboard paste failed. Use your terminal’s Paste command instead.');
    }
  }
  throw new Error('No clipboard helper found. Use your terminal’s Paste command instead.');
}
/** Invoked only by the local user's explicit Copy action. */
export async function copyText(text: string): Promise<void> {
  const choices = process.platform === 'darwin' ? [['pbcopy']] : process.platform === 'win32' ? [['clip']] : [['wl-copy'], ['xclip', '-selection', 'clipboard']];
  for (const [name, ...args] of choices) {
    const binary = await findExecutable(name!); if (!binary) continue;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(binary, args, { stdio: ['pipe', 'ignore', 'ignore'], shell: false });
      const timer = setTimeout(() => { child.kill(); reject(new Error('Clipboard copy timed out')); }, 3000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('Clipboard copy failed')); });
      child.stdin.on('error', () => {}); child.stdin.end(text);
    }); return;
  }
  throw new Error('No clipboard helper found. Press v to reveal the invite locally.');
}
