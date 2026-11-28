import { spawn } from 'node:child_process';
import { findExecutable } from './harness.js';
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
