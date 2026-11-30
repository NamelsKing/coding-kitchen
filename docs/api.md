# TypeScript API

Build first, then import from the local package. The public entrypoint exports
`KitchenStore`, `KitchenSession`, `TaskEngine`, `Membership`, `AcpHarness`,
allowance helpers and archive/workspace functions. Protocol and persisted state
use wire protocol v5, settings v1 and code artifacts v1 (Files artifacts v2); this early API can change before a stable release.

```ts
import {
  KitchenStore, KitchenSession, configuredHarness, createInvite,
} from 'coding-kitchen';

const store = new KitchenStore('/absolute/private/team-state');
await store.open();
const settings = (await store.settings()) ?? {
  version: 1 as const,
  name: 'Alex', harness: 'codex' as const,
  auto: false, discloseAllowance: false,
  invite: createInvite(store.identity, 'Small Team', 'Alex'),
  history: [], ballots: {}, frozen: false,
};
await store.saveSettings(settings);
const session = new KitchenSession(
  store, settings, await configuredHarness(settings.harness, store, settings.execution),
);
session.on('notice', console.log);
await session.start();
// Wait until your team has joined and initial cook keys have been admitted.
const recipe = await session.engine.submit('Explain the retry backoff', {
  title: 'Retry backoff', shareTitle: false,
});
console.log(recipe.id);
// On the accepting cook: await session.engine.accept(recipeId).
// When finished with this process: await session.stop().
```

`engine.submit(prompt, { repository, projectId, kind, worker, title, shareTitle, timeoutMs })`
creates a question, committed-source Code task, or independent `kind: "files"` task. `offer`, `accept`, `decline`,
`claim`, `cancel`, `handoff`, `followup(id, prompt)` and `closeRecipe(id)` mirror the dashboard. `tasks` holds private local
recipes. The `statuses` map exposes claimable announcements. Pass its exact key to `claim(key)`
to select both the recipe and its authenticated requester. A bare recipe UUID also works when
only one requester advertises it. Durable local recipes use the UUID alone, so a cook can retain
work from only one requester for a given UUID. Listen for `change`,
`offered`, `finished`, `checkpoint` and `notice` events.

`KitchenSession` creates numbered, open recipes by default. `TaskEngine` callers
can opt in with `recipeStages: true`; old saved records retain manual application.
`stageRecord(id, number)` reads a full saved stage, and `retryApply(id)` retries a
conflicted verified code result. `task.recipeWorktree` contains chief-local path
and checkpoint metadata; it is never a peer-selected folder. Application is
idempotent per attempt/digest. Each follow-up uses a fresh attempt/session and
prefers the previous cook. `finished` means a stage response arrived, not that the
chief closed the recipe.

Governance uses `session.propose(action)` and `session.vote(proposalId, approve)`.
Actions are `admit` with `{key,name}`, `remove` with `{key}`, and `lock`.
Only the creator may approve setup changes; locked changes require majority
certificates. `session.joining` and `session.proposals` expose pending operations.
The invite is a team secret; never log it to a public service.

Shutdown drains accepted local commands and source preparation before releasing
state ownership. `store.close()` ends that instance; use a new `KitchenStore`
to reopen the directory.

`membership.encodedHistory` returns an immutable `{ json, hash }` snapshot cached
for the current verified history. Unchanged histories and exact verified prefixes
reuse their validation; cold starts and changed certificates still verify signatures.

## Execution boundary

Production ACP execution fails closed without a trusted local `SandboxLauncher`.
Bare adapters have `executionReady === false`. `configuredHarness(id, store, mode)`
selects only an attested credential-injection profile. A selected agent needs a cook-owned runtime binding. There is no unsafe launch
switch. Do not substitute
a plain host `spawn` or a changed working directory for that boundary.

The launcher is supplied by trusted local integration code, never through task
messages, model output or peer settings. Unit tests inject a fake agent process;
they do not establish sandbox confinement for a real provider. A managed launcher
returns `{ child, cwd, close }`: `cwd` is the guest path and `close()` stops every
task process, collects verified files and removes the runtime. ACP awaits it before
returning or completing cancellation. Killing docker-exec alone is insufficient.
Runtime inputs must be private copied task workspaces, not normal Git checkouts;
use `TaskEngine` to prepare Code snapshots and retain their trusted metadata.

`runtime verify codex` is a locally invoked, bounded verification flow.
It withdraws prior readiness first and
requires synthetic injection, contained transport, lifecycle, authenticated coding
and streamed cancellation to pass. It calls the subscription with synthetic data;
setup and login never invoke it automatically. The runtime checks the installed
binary/code fingerprint, native template digest and exact public credential-kit
bytes before normal launches. The task-facing transport cannot choose host paths,
commands or destinations, and holds no real provider credential.

`ProjectSources(store)` manages locally approved source registrations through
`add(id, directory, options)`, `list()`, `get(id)`, `sync(id)`, `snapshot(id, taskId)`
and `remove(id)`. `sync(id)` returns a source lease with `project`, `repository`,
`base` and `release()`. Keep the lease while reading its exact source and call
`release()` in `finally`; `snapshot()` and the task engine do this automatically.
`clone(id, remote, newDirectory, { branch })` clones an approved
remote into a chief-selected new folder before registering it. Options are `branch`, `remoteName` (default `origin`) and `local`
(no network). Registered outgoing Code tasks automatically use this source. The
host-only fetch controller accepts no peer-selected paths, remote URLs or Git
commands, and never merges into the original checkout. `snapshot` returns bounded
committed bytes and their exact base; a failed refresh rejects the new task.

Each ACP run creates a new session with trusted project-only system context and
no host filesystem/terminal callbacks or MCP servers. Native Codex threads are
ephemeral, do not save prompt history, and disable memory use/generation and web
search. Resume/fork and policy-writing requests are rejected. These instructions
supplement runtime isolation; they do not establish model-level secrecy on their own.

Any `Harness` implements `id`, `run(task)` and `allowance()`. The interface makes
provider execution mockable without a provider login. Unknown allowance has an
empty window array, not zero utilization. A refusal/cancel/timeout is not success.

`sourceSnapshot` → `createWorkspace` → `collectChanges` → `readArtifact` →
`stageArtifact` is the code transport flow. New recipe worktrees apply verified
file maps with an exact-base/clean check, backups and a durable recovery intent.
`applyArtifact` remains a separate explicit
operation. It applies the manifest's verified file map, not executable patch
instructions. `canonicalCodeArtifact` rebuilds peer diffs from the verified file
map and original source before staging/export/handoff. Generated task repos use
clean configuration and separate trusted Git metadata. Workspaces without that metadata require a fresh attempt. `createPullRequest` is separate and
uses local Git/gh access.

Limits are enforced before accepting archives or allocating transfer buffers.
Peer keys are authenticated on the wire; modifying a local whitelist cannot
make other peers approve it. Never expose the private store or raw task records
through a shared HTTP endpoint.

The terminal implementation separates outgoing and incoming tasks and omits the
invite secret from ordinary view snapshots. Reveal/copy is an explicit local UI
action. Keep actual task output private when capturing your own sessions.

## Results, runtime and reconnects

`exportTaskResult(task, newDirectory)` explicitly exports `response.txt` and, for
Code/Files respectively, `changes.patch`/`files.tar`. The directory must not exist.
`packFiles`, `readFilesArtifact`, `collectFiles` and `stageFiles` implement the
independent-file flow with the same path/type/count/size boundaries as Code
archives. Neither export path executes the patch or extracts into a project.

`engine.setHours(number | null)` controls daily hours (`null` unlimited, 0–24).
`engine.worktime.snapshot()` exposes saved-day usage, timezone, remaining runtime
and availability; current work is never cancelled by exhaustion. Persist local
preferences with `session.persist()` after changing them.

`engine.setRecovery(boolean)` controls requester automatic reassignment, separate
from `engine.setAuto(boolean)` for cook acceptance. `engine.checkHealth()` performs
one bounded health/retry pass; the engine already schedules this every 30 seconds.

Completed work is persisted before delivery. A digest binds task/attempt,
response bytes, artifact bytes and completion metadata. Offer/ready/receipt
messages allow idempotent retry and preserve final results when either process
restarts. Interrupted execution itself is never automatically resumed. Private
pings use nonces and consecutive misses; public presence is only a scheduling hint.

## Cook project policy

Settings default to no incoming grants. On the cook, use
`session.setProjectPolicy(policy)` to commit a strict local rule set before
activating it. `engine.projectPolicy` returns a defensive copy; direct engine
integrations must pass `EngineOptions.projectPolicy` and persist local changes.
Policy input is never read from network configuration or prompt text.

```ts
import { denyAllProjects, editProjectRule } from 'coding-kitchen';
const policy = editProjectRule(denyAllProjects(), requesterKey, rule => {
  rule.projects = ['parser'];
  rule.questions = true;
  rule.files = false;
});
await session.setProjectPolicy(policy);
// On the requester:
await session.engine.submit('Fix empty input', {
  repository: '/absolute/local/repo', projectId: 'parser', worker: cookKey,
});
```

`session.updateProjectPolicy(current => next)` evaluates local edits inside the
persistence queue, so overlapping changes cannot undo a revocation. Helpers
`setKitchenScope(policy, kind, enabled, projectId?)` and
`setRequesterPermission(policy, key, kind, enabled, projectId?)` return validated
policies. A shared kitchen scope is an explicit cook opt-in for currently
admitted members; per-member denials take precedence.

Without a shared kitchen scope, the authenticated requester key and ID must match the cook's Code rule.
Questions/Files use separate per-requester flags. IDs contain 1–64 lowercase
letters/numbers/dots/underscores/hyphens and cannot select a host folder. Their
contents are still untrusted; labels do not prove repository provenance.
Policy is checked on offers, acceptance, input, execution and result delivery.
Revocation aborts affected work before network waits and blocks late messages.
It cannot retract data already sent. Old saved records remain readable; incompatible peers cannot silently omit protocol controls. Runtime isolation is a separate mandatory
gate: policy approval alone never makes `executionReady` true.

## Operational logging

`KitchenStore` owns `store.logs`, an `AuditLog`, for writable sessions. It starts
after the state lock is acquired and closes/flushed with the store. Read-only
`store.open(false)` does not create logs. Subscribe to `store.logs.on('warning',
handler)` before opening for fixed, content-free failure notices; sessions forward
them as `notice`. An unsafe log directory on startup rejects `open()` and releases
the state lock. Runtime failures warn and leave task state independently persisted.

Defaults exported as `DEFAULT_LOG_POLICY`: seven-day retention, UTC daily rotation,
1 MiB or 10,000 lines per segment, 14 segments and 10 MiB total. Cleanup runs on
startup/writes and every 60 seconds while idle. All limits apply together, so
high volume can retain less than seven days. A new segment is used on every restart.
Only managed filenames are pruned; links and non-private managed files are rejected.

Trusted local callers may override these finite limits when constructing a store:

```ts
const store = new KitchenStore('/absolute/private/team-state', {
  policy: { retentionDays: 7, maxFileBytes: 1_048_576, maxLines: 10_000,
    maxFiles: 14, maxTotalBytes: 10_485_760 },
});
store.logs.on('warning', message => console.error(message));
await store.open();
// record() accepts fixed event names and allowlisted enums, IDs, booleans/counts.
store.logs.record('task.changed', { taskId: recipe.id, state: 'queued' });
await store.logs.flush();
await store.close();
```

Overrides never come from task/peer messages. The queue holds at most 1,024
operations; overflow is summarized by `log.dropped`, invalid metadata by
`log.invalid`. Unknown fields are stripped before queueing, not serialized.
Do not add free-form task text, paths, CLI arguments or raw errors to events.
This is best-effort content-free diagnostics, not an agent transcript or proof
of OS confinement. Task/result data retention is separate.

## Agent adapters

```ts
import { agentAdapter, discoverAgents, agentCommand, defaultHarness } from 'coding-kitchen';

const definitions = await discoverAgents(); // PATH discovery; no agent is started
const cursor = agentAdapter('cursor');       // command aliases, setup links and protocol metadata
const command = await agentCommand('claude'); // a literal executable/args/env recipe
const adapter = await defaultHarness('claude');
```

`agentAdapter(id)` returns an independent definition for `codex`, `claude`,
`cursor` or `pi`. `discoverAgent(id)` and `discoverAgents()` report executable
presence and missing requirements; they never authenticate or execute an agent.
Command availability is separate from an application's trusted runtime binding.

- Codex uses the bundled `@agentclientprotocol/codex-acp` bridge.
- Claude Code uses bundled `@agentclientprotocol/claude-agent-acp`, with the
  native executable supplied through `CLAUDE_CODE_EXECUTABLE`.
- Cursor uses `agent acp`, falling back to `cursor-agent acp`. Cursor owns the
  `cursor_login` authentication method. Its `cursor/ask_question` and
  `cursor/create_plan` requests require application-specific handling.
- Pi requires **both** `pi` and the separate **`pi-acp@0.0.35`** bridge from
  [svkozak/pi-acp](https://github.com/svkozak/pi-acp). Native `pi --mode rpc`
  speaks a different protocol. Discovery identifies command presence, not the
  provenance or version of a locally installed executable.

`AcpHarness` supplies the shared initialize/session/prompt, streamed response,
permission, timeout and cancellation API. A trusted `SandboxLauncher` provides
isolation and lifecycle management; constructing a command or bare adapter never
starts work. Provider-owned authentication stays with the cook. Unknown provider
allowance remains unknown rather than being inferred from context/token usage.

`checkRequirements()` returns a read-only local checklist; `formatRequirements()`
formats it for the terminal. `coding-kitchen doctor --json --harness pi` exposes
that checklist through the CLI. It checks tools and a local engine, and does not
inspect provider sign-in, run agents, install packages or grant task permissions.

## Cook-local automatic routing

`engine.submit(prompt, {kind: 'auto'})` defers context selection to the accepting
cook. Do not combine `auto` with `repository` or `projectId`; use an explicit code
request for a chief-selected source. `task.routing` records the selected kind,
project/base/source hash where applicable. It is private and bound to delivery
provenance. `task.sourceOwner` restricts forwarding of cook-only source.

Use `projectSourceKey(await sources.get(id))` to bind local-source consent to the
current registration. `setLocalSource(policy, id, true, registrationKey)` changes
only disclosure consent; existing kitchen/per-member code grants remain separate.
Removing/re-registering a source cannot inherit an old consent. Scope edits use
`session.updateProjectPolicy(current => next)` to preserve concurrent revocations.
The selector sees only eligible IDs and owner descriptions in an isolated empty
workspace; strict output cannot select a host path or authorize a new project.
