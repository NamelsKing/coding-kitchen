import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { KitchenSession } from './session.js';
import { exportTaskResult } from './results.js';
import { readArtifact } from './artifacts.js';
import { applyArtifact, createPullRequest } from './workspace.js';
import { terminalText } from './harness.js';
import type { PermissionGate } from './ui.js';
import type { Screen } from './view.js';
import { AUDIT_COMMANDS, type AuditMetadata } from './logging.js';
import { setRequesterPermission, ProjectIdSchema } from './project-policy.js';
import { ProjectSources, projectSourceKey } from './project-sources.js';
import { recipeChanges } from './recipe-worktree.js';

export interface CommandResult { notice?: string; repository?: string | null; projectId?: string; selected?: string | null; titleShared?: boolean; destinationName?: string | null; screen?: Screen; taskMode?: 'question' | 'code' | 'files' | 'auto'; stageDetail?: { id: string; text: string; resultInfo: string } }

export const COMMAND_HELP = '/help · /config · /logs · /invite · /to COOK|auto · /accept ID · /decline ID · /claim ID · /offer ID COOK · /show ID · /followup ID TEXT · /close ID · /stage ID NUMBER · /cancel ID · /handoff ID · /use PROJECT · /sync [PROJECT] · /repo PATH · /project ID · /project allow|deny KEY ID [source] · /projects · /questions KEY on|off · /file-tasks KEY on|off · /question · /files · /export ID NEW_DIRECTORY · /hours unlimited|0–24 · /recovery manual|auto · /title TEXT · /share-title on|off · /auto on|off · /limits on|off · /harness codex|claude|cursor|pi · /admit KEY · /suggest KEY NAME · /remove KEY · /lock · /vote ID yes|no · /apply ID yes · /pr ID yes · /refresh · /usage · /quit';
export function uniqueId(prefix: string | undefined, ids: Iterable<string>): string {
  if (!prefix || prefix.length < 4) throw new Error('Use at least four characters of the displayed ID/key');
  const matches = [...ids].filter(id => id.startsWith(prefix));
  if (matches.length !== 1) throw new Error('ID/key is missing or ambiguous'); return matches[0]!;
}
const toggle = (word?: string): boolean => { if (!['on', 'off'].includes(word ?? '')) throw new Error('Choose on or off'); return word === 'on'; };
export function commandHandler(session: KitchenSession, gate: PermissionGate, quit: () => void) {
  let files = false, automaticContext = true;
  let repository: string | null = null, title: string | undefined, shareTitle = false, destination: string | undefined, projectId: string | undefined;
  const execute = async (line: string): Promise<CommandResult> => {
    const engine = session.engine;
    if (!line.trim()) return {};
    if (!line.startsWith('/')) {
      if (repository && !projectId) throw new Error('Choose /project ID before sending a Code task. The cook must approve that ID for your key.');
      const task = await engine.submit(line, { ...(repository ? { repository, projectId: projectId! } : {}), ...(files ? { kind: 'files' as const } : automaticContext && !repository ? { kind: 'auto' as const } : {}), ...(title ? { title } : {}), ...(destination ? { worker: destination } : {}), shareTitle }); title = undefined;
      return { selected: task.id, notice: `Recipe ${task.id.slice(0, 8)} ${task.state}.` };
    }
    const [command, ...args] = line.trim().split(/\s+/);
    const id = (): string => uniqueId(args[0], engine.tasks.keys());
    const cook = (prefix?: string): string => uniqueId(prefix, session.membership.state.members.map(m => m.key));
    if (command === '/to') {
      if (args[0] === 'auto') { destination = undefined; return { destinationName: null, notice: 'Next tasks use automatic cook selection.' }; }
      const key = cook(args[0]); if (key === session.store.identity.key) throw new Error('Choose another cook'); destination = key;
      const name = session.membership.state.members.find(member => member.key === key)!.name;
      return { destinationName: name, notice: `Next tasks go to ${name}. Use /to auto for automatic selection.` };
    }
    if (command === '/auto-route') { automaticContext = true; files = false; repository = null; projectId = undefined; return { taskMode: 'auto', repository: null, notice: 'The cook’s agent chooses project context for the next request.' }; }
    if (command === '/help') return { screen: 'help', notice: 'Keyboard controls and commands.' };
    if (command === '/use') {
      const project = await new ProjectSources(session.store).get(args[0] ?? '');
      repository = project.directory; projectId = project.id; files = false; automaticContext = false;
      return { repository, projectId, taskMode: 'code', notice: `Using ${project.id}; source is refreshed before each new task. Host working tree is unchanged.` };
    }
    if (command === '/sync') {
      const result = await new ProjectSources(session.store).sync(args[0] ?? projectId ?? '');
      try { return { notice: `${result.project.id}: ${result.base}. Existing tasks keep their original base.` }; }
      finally { await result.release(); }
    }
    if (command === '/projects') { const policy = engine.projectPolicy; return { notice: `Kitchen: code [${policy.kitchen?.projects.join(', ') || 'none'}], questions ${policy.kitchen?.questions ? 'on' : 'off'}, files ${policy.kitchen?.files ? 'on' : 'off'}. Member rules: ${policy.rules.length}; explicit denials: ${policy.denied?.length ?? 0}. Manage effective access in Projects.` }; }
    if (command === '/project') {
      if (args.length === 1 && !['allow', 'deny'].includes(args[0]!)) { projectId = ProjectIdSchema.parse(args[0]); return { projectId, notice: `Outgoing Code project: ${projectId}. This does not grant any cook access.` }; }
      if (args.length < 3 || args.length > 4 || !['allow', 'deny'].includes(args[0] ?? '') || args.length === 4 && (args[0] !== 'allow' || args[3] !== 'source')) throw new Error('Use /project ID or /project allow|deny REQUESTER_KEY ID [source]');
      const peer = cook(args[1]), id = ProjectIdSchema.parse(args[2]);
      await session.updateProjectPolicy(current => { if (args[0] === 'allow' && current.localSources?.some(source => source.projectId === id) && args[3] !== 'source') throw new Error('Local-source sharing is configured. Use the app’s member permission screen, or append source to explicitly allow this member to receive committed local source.'); return setRequesterPermission(current, peer, 'code', args[0] === 'allow', id); });
      return { notice: `${args[0] === 'allow' ? 'Allowed' : 'Revoked'} Code project ${id} for ${peer.slice(0, 8)}. Questions/Files keep separate permissions.${args[0] === 'allow' && engine.projectPolicy.localSources?.some(source => source.projectId === id) ? ' This member may also receive the consented committed local source.' : ''}` };
    }
    if (command === '/questions' || command === '/file-tasks') {
      if (args.length !== 2) throw new Error('Use /questions KEY on|off or /file-tasks KEY on|off');
      const peer = cook(args[0]), enabled = toggle(args[1]);
      await session.updateProjectPolicy(current => setRequesterPermission(current, peer, command === '/questions' ? 'question' : 'files', enabled));
      return { notice: `${command === '/questions' ? 'Questions' : 'Files tasks'} ${enabled ? 'allowed' : 'revoked'} for ${peer.slice(0, 8)}.` };
    }
    if (command === '/logs') {
      const p = session.store.logs.policy;
      return { notice: `Private operational logs: ${session.store.logs.root} · ${p.retentionDays} days · ${p.maxFileBytes} bytes/${p.maxLines} lines per file · ${p.maxFiles} files/${p.maxTotalBytes} bytes total. No task content.` };
    }
    if (command === '/config' || command === '/settings') return { screen: 'settings', notice: 'Local settings. ↑↓ choose, Enter changes a value.' };
    if (command === '/refresh') { await engine.refreshAllowance(); return { notice: 'Allowance refreshed.' }; }
    if (command === '/quit') { quit(); return {}; }
    if (command === '/repo') { const path = line.slice(6).trim(); if (!path) throw new Error('Provide a repository path after /repo'); repository = resolve(path); files = false; return { repository, taskMode: 'code', notice: 'Next task sends a clean committed snapshot to its accepting cook.' }; }
    if (command === '/files') { automaticContext = false; repository = null; files = true; return { repository, taskMode: 'files', notice: 'Next task returns independent files from its isolated task folder.' }; }
    if (command === '/question') { automaticContext = false; repository = null; files = false; return { repository, taskMode: 'question', notice: 'Next recipe is a text question.' }; }
    if (command === '/title') { title = terminalText(line.slice(7).trim()).slice(0, 120); return { notice: `Next title: ${title}` }; }
    if (command === '/share-title') { shareTitle = toggle(args[0]); return { titleShared: shareTitle, notice: `Title visibility: ${shareTitle ? 'approved cooks' : 'participants only'}` }; }
    if (command === '/followup') {
      const task = await engine.followup(id(), /^\/followup\s+\S+\s([\s\S]*)$/.exec(line)?.[1] ?? '');
      return { selected: task.id, notice: `Stage ${task.stage} ${task.state}.` };
    }
    if (command === '/close') { await engine.closeRecipe(id()); return { selected: id(), notice: 'Recipe closed. Worktree and stage history retained.' }; }
    if (command === '/stage') {
      const record = await engine.stageRecord(id(), Number(args[1]));
      return { selected: id(), notice: `Viewing stage ${record.stage}. /show ID returns to the current stage.`,
        stageDetail: { id: record.id, text: `Stage ${record.stage} · ${record.state}\n\n${record.text}`, resultInfo: record.resultInfo ?? 'No file artifact.' } };
    }
    if (command === '/show') return { selected: id(), notice: 'Selected recipe.' };
    if (command === '/allow' || command === '/deny') { gate.resolve(command === '/allow'); return { notice: 'Local permission decision sent.' }; }
    if (command === '/auto' || command === '/limits') {
      if (command === '/auto') await engine.setAuto(toggle(args[0])); else engine.discloseAllowance = toggle(args[0]);
      await session.persist(); await engine.announce(); return { notice: command === '/auto' ? `Automatic pickup ${engine.auto ? 'enabled' : 'disabled'}. Tool decisions remain local.` : `Allowance disclosure ${engine.discloseAllowance ? 'enabled' : 'disabled'}.` };
    }
    if (command === '/hours') {
      const word = args[0]; if (word !== 'unlimited' && (!word || !/^\d+(?:\.\d+)?$/.test(word))) throw new Error('Use /hours unlimited or /hours NUMBER (0–24)');
      await engine.setHours(word === 'unlimited' ? null : Number(word)); await session.persist();
      return { notice: `Daily cook budget: ${engine.worktime.limitHours ?? 'unlimited'}${engine.worktime.limitHours === null ? '' : ' hours'}. Running tasks keep going.` };
    }
    if (command === '/recovery') {
      if (!['auto', 'manual'].includes(args[0] ?? '')) throw new Error('Use /recovery manual|auto');
      await engine.setRecovery(args[0] === 'auto'); await session.persist(); return { notice: `Requester recovery: ${args[0]}. Cook acceptance policy stays local.` };
    }
    if (command === '/export') {
      const task = engine.own(id()), destination = line.trim().replace(/^\/export\s+\S+\s*/, '');
      if (!destination) throw new Error('Use /export ID NEW_DIRECTORY');
      const target = resolve(destination); await exportTaskResult(task, target); return { notice: `Exported response${task.kind === 'code' ? ' and changes.patch' : task.kind === 'files' ? ' and files.tar' : ''} to ${target}.` };
    }
    if (command === '/usage') return { notice: `${engine.allowance.note} ${engine.allowance.windows.map(w => `${w.label}: ${w.usedPercent}% used; resets ${w.resetsAt ?? 'unknown'}`).join(' · ')}${engine.allowance.credits ? ` · credits: ${engine.allowance.credits.unlimited ? 'unlimited' : engine.allowance.credits.balance ?? 'balance unknown'}` : ' · credits unknown'}` };
    if (command === '/harness') {
      const selected = args[0]; if (!['codex', 'claude', 'cursor', 'pi'].includes(selected ?? '')) throw new Error('Choose codex, claude, cursor or pi');
      await session.setHarness(selected as 'codex' | 'claude' | 'cursor' | 'pi'); return { notice: `Using ${selected}.` };
    }
    if (command === '/accept') { await engine.accept(id()); return { notice: 'Task accepted. The prompt and source transfer privately to this cook.' }; }
    else if (command === '/decline') { await engine.decline(id()); return { notice: 'Offer declined.' }; }
    else if (command === '/cancel') await engine.cancel(id());
    else if (command === '/handoff') await engine.handoff(id());
    else if (command === '/offer') await engine.offer(id(), cook(args[1]));
    else if (command === '/claim') await engine.claim(uniqueId(args[0], engine.statuses.keys()));
    else if (command === '/admit') {
      const key = uniqueId(args[0], session.joining.keys()); await session.propose({ type: 'admit', member: { key, name: session.joining.get(key)! } });
    } else if (command === '/suggest') {
      const key = args[0], name = args.slice(1).join(' ');
      if (!key || !/^[a-f0-9]{64}$/.test(key) || !name) throw new Error('Use /suggest FULL_KEY NAME');
      await session.network.broadcast({ type: 'governance.suggest', key, name }); session.rememberCandidate(key, name);
    } else if (command === '/remove') await session.propose({ type: 'remove', key: cook(args[0]) });
    else if (command === '/lock') await session.propose({ type: 'lock' });
    else if (command === '/vote') {
      if (!['yes', 'no'].includes(args[1] ?? '')) throw new Error('Use /vote ID yes|no');
      await session.vote(uniqueId(args[0], session.proposals.keys()), args[1] === 'yes');
    } else if (command === '/invite') return { screen: 'invite', notice: 'Private invite is hidden. Press c to copy or v to reveal locally.' };
    else if (command === '/apply' || command === '/pr') {
      const task = engine.own(id());
      if (args[1] !== 'yes') throw new Error(`${command} requires a local explicit yes after reviewing the staged files`);
      if (task.recipeWorktree && command === '/apply') {
        await engine.retryApply(task.id); return { notice: 'Verified stage applied to recipe worktree.' };
      }
      if (task.recipeWorktree && task.application?.state !== 'applied') throw new Error('Resolve the current stage before opening a PR');
      if (!task.repository || !task.resultPath || !task.baseCommit || task.state !== 'done') throw new Error('No verified code result for this recipe');
      if (task.repositoryRegistration) { const project = await new ProjectSources(session.store).get(task.projectId ?? ''); if (projectSourceKey(project) !== task.repositoryRegistration || project.directory !== task.repository) throw new Error('Chief project registration changed; this result cannot write the former checkout.'); }
      const base = task.recipeWorktree?.sourceBase ?? task.recipeWorktree?.base ?? task.baseCommit;
      const artifact = task.recipeWorktree ? await recipeChanges(task.recipeWorktree, task.id, base) : await readArtifact(await readFile(task.resultPath), { taskId: task.id, baseCommit: base });
      if (command === '/apply') {
        const backup = await applyArtifact(task.repository, artifact, join(session.store.root, 'backups'));
        return { notice: `Applied verified files. Backup: ${backup}. Run your tests before /pr.` };
      }
      const bodyFile = join(session.store.root, 'pr-body.md');
      if (task.recipeWorktree) await applyArtifact(task.repository, artifact, join(session.store.root, 'backups'));
      await writeFile(bodyFile, `## Changes\n\n${artifact.manifest.comment}\n\nPrepared through Coding Kitchen; reviewed and committed by the requester.\n`, { mode: 0o600 });
      return { notice: await createPullRequest(task.repository, { branch: `kitchen/${task.id.slice(0, 8)}`, title: task.title === 'Private recipe' ? 'Coding Kitchen changes' : task.title,
        bodyFile, paths: [...artifact.manifest.deleted, ...artifact.manifest.files.map(f => f.path)], expectedBase: base }) };
    } else throw new Error('Unknown command. /help lists the kitchen controls.');
    return { notice: 'Done.' };
  };
  return (line: string): Promise<CommandResult> => session.store.operation(async () => {
    if (!line.trim()) return {};
    const word = line.startsWith('/') ? line.trim().split(/\s+/, 1)[0]!.slice(1) : 'submit';
    const command = (AUDIT_COMMANDS as readonly string[]).includes(word) ? word as AuditMetadata['command'] : 'unknown';
    try { const result = await execute(line); session.store.logs.record('command.finished', { command, outcome: 'success' }); return result; }
    catch (error) { session.store.logs.record('command.finished', { command, outcome: 'failure' }); throw error; }
  });
}
