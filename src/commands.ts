import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { KitchenSession } from './session.js';
import { encodeInvite } from './membership.js';
import { readArtifact } from './artifacts.js';
import { applyArtifact, createPullRequest } from './workspace.js';
import { terminalText } from './harness.js';
import type { PermissionGate } from './ui.js';

export const COMMAND_HELP = '/accept ID · /decline ID · /claim ID · /offer ID COOK · /show ID · /cancel ID · /handoff ID · /repo PATH · /question · /title TEXT · /share-title on|off · /auto on|off · /limits on|off · /harness codex|claude|cursor|pi · /admit KEY · /suggest KEY NAME · /remove KEY · /lock · /vote ID yes|no · /apply ID yes · /pr ID yes · /invite · /usage · /quit';
export function uniqueId(prefix: string | undefined, ids: Iterable<string>): string {
  if (!prefix || prefix.length < 4) throw new Error('Use at least four characters of the displayed ID/key');
  const matches = [...ids].filter(id => id.startsWith(prefix));
  if (matches.length !== 1) throw new Error('ID/key is missing or ambiguous'); return matches[0]!;
}
const toggle = (word?: string): boolean => { if (!['on', 'off'].includes(word ?? '')) throw new Error('Choose on or off'); return word === 'on'; };
export function commandHandler(session: KitchenSession, gate: PermissionGate, quit: () => void) {
  let repository: string | null = null, title: string | undefined, shareTitle = false;
  return async (line: string): Promise<{ notice?: string; repository?: string | null; selected?: string | null }> => {
    const engine = session.engine;
    if (!line.trim()) return {};
    if (!line.startsWith('/')) {
      const task = await engine.submit(line, { ...(repository ? { repository } : {}), ...(title ? { title } : {}), shareTitle }); title = undefined;
      return { selected: task.id, notice: `Recipe ${task.id.slice(0, 8)} ${task.state}.` };
    }
    const [command, ...args] = line.trim().split(/\s+/);
    const id = (): string => uniqueId(args[0], engine.tasks.keys());
    const cook = (prefix?: string): string => uniqueId(prefix, session.membership.state.members.map(m => m.key));
    if (command === '/help') return { notice: COMMAND_HELP };
    if (command === '/quit') { quit(); return {}; }
    if (command === '/repo') { repository = resolve(line.slice(6).trim()); return { repository, notice: 'Next recipe sends a clean committed snapshot to its accepting cook. Review the repository first.' }; }
    if (command === '/question') { repository = null; return { repository, notice: 'Next recipe is a text question.' }; }
    if (command === '/title') { title = terminalText(line.slice(7).trim()).slice(0, 120); return { notice: `Next title: ${title}` }; }
    if (command === '/share-title') { shareTitle = toggle(args[0]); return { notice: `Title visibility: ${shareTitle ? 'approved cooks' : 'participants only'}` }; }
    if (command === '/show') return { selected: id(), notice: 'Selected recipe.' };
    if (command === '/allow' || command === '/deny') { gate.resolve(command === '/allow'); return { notice: 'Local permission decision sent.' }; }
    if (command === '/auto' || command === '/limits') {
      if (command === '/auto') await engine.setAuto(toggle(args[0])); else engine.discloseAllowance = toggle(args[0]);
      await session.persist(); await engine.announce(); return { notice: command === '/auto' ? `Automatic pickup ${engine.auto ? 'enabled' : 'disabled'}. Tool decisions remain local.` : `Allowance disclosure ${engine.discloseAllowance ? 'enabled' : 'disabled'}.` };
    }
    if (command === '/usage') return { notice: `${engine.allowance.note} ${engine.allowance.windows.map(w => `${w.label}: ${w.usedPercent}% used; resets ${w.resetsAt ?? 'unknown'}`).join(' · ')}${engine.allowance.credits ? ` · credits: ${engine.allowance.credits.unlimited ? 'unlimited' : engine.allowance.credits.balance ?? 'balance unknown'}` : ' · credits unknown'}` };
    if (command === '/harness') {
      const selected = args[0]; if (!['codex', 'claude', 'cursor', 'pi'].includes(selected ?? '')) throw new Error('Choose codex, claude, cursor or pi');
      await session.setHarness(selected as 'codex' | 'claude' | 'cursor' | 'pi'); return { notice: `Using ${selected}.` };
    }
    if (command === '/accept') await engine.accept(id());
    else if (command === '/decline') await engine.decline(id());
    else if (command === '/cancel') await engine.cancel(id());
    else if (command === '/handoff') await engine.handoff(id());
    else if (command === '/offer') await engine.offer(id(), cook(args[1]));
    else if (command === '/claim') await engine.claim(uniqueId(args[0], engine.statuses.keys()));
    else if (command === '/admit') {
      const key = uniqueId(args[0], session.joining.keys()); await session.propose({ type: 'admit', member: { key, name: session.joining.get(key)! } });
    } else if (command === '/suggest') {
      const key = args[0], name = args.slice(1).join(' ');
      if (!key || !/^[a-f0-9]{64}$/.test(key) || !name) throw new Error('Use /suggest FULL_KEY NAME');
      await session.network.broadcast({ type: 'governance.suggest', key, name }); session.joining.set(key, name); session.emit('change');
    } else if (command === '/remove') await session.propose({ type: 'remove', key: cook(args[0]) });
    else if (command === '/lock') await session.propose({ type: 'lock' });
    else if (command === '/vote') {
      if (!['yes', 'no'].includes(args[1] ?? '')) throw new Error('Use /vote ID yes|no');
      await session.vote(uniqueId(args[0], session.proposals.keys()), args[1] === 'yes');
    } else if (command === '/invite') return { notice: `Private invite (share only with your team): ${encodeInvite(session.membership.invite)}` };
    else if (command === '/apply' || command === '/pr') {
      const task = engine.own(id());
      if (args[1] !== 'yes') throw new Error(`${command} requires a local explicit yes after reviewing the staged files`);
      if (!task.repository || !task.resultPath || !task.baseCommit || task.state !== 'done') throw new Error('No verified code result for this recipe');
      const artifact = await readArtifact(await readFile(task.resultPath), { taskId: task.id, baseCommit: task.baseCommit });
      if (command === '/apply') {
        const backup = await applyArtifact(task.repository, artifact, join(session.store.root, 'backups'));
        return { notice: `Applied verified files. Backup: ${backup}. Run your tests before /pr.` };
      }
      const bodyFile = join(session.store.root, 'pr-body.md');
      await writeFile(bodyFile, `## Changes\n\n${artifact.manifest.comment}\n\nPrepared through Coding Kitchen; reviewed and committed by the requester.\n`, { mode: 0o600 });
      return { notice: await createPullRequest(task.repository, { branch: `kitchen/${task.id.slice(0, 8)}`, title: task.title === 'Private recipe' ? 'Coding Kitchen changes' : task.title,
        bodyFile, paths: [...artifact.manifest.deleted, ...artifact.manifest.files.map(f => f.path)], expectedBase: task.baseCommit }) };
    } else throw new Error('Unknown command. /help lists the kitchen controls.');
    return { notice: 'Done.' };
  };
}
