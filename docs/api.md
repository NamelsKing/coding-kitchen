# TypeScript API

Build first, then import from the local package. The public entrypoint exports
`KitchenStore`, `KitchenSession`, `TaskEngine`, `Membership`, `AcpHarness`,
allowance helpers and archive/workspace functions. Protocol and persisted state
are version 1; this early API can change before a stable release.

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
  store, settings, await configuredHarness(settings.harness),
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

`engine.submit(prompt, { repository, worker, title, shareTitle, timeoutMs })`
creates a question or committed-source coding task. `offer`, `accept`, `decline`,
`claim`, `cancel` and `handoff` mirror the dashboard. `tasks` holds private local
recipes; `statuses` holds only public-within-kitchen metadata. Listen for `change`,
`offered`, `finished`, `checkpoint` and `notice` events.

Governance uses `session.propose(action)` and `session.vote(proposalId, approve)`.
Actions are `admit` with `{key,name}`, `remove` with `{key}`, and `lock`.
Only the creator may approve setup changes; locked changes require majority
certificates. `session.joining` and `session.proposals` expose pending operations.
The invite is a team secret; never log it to a public service.

## A custom ACP bridge

```ts
import { AcpHarness } from 'coding-kitchen';
const harness = new AcpHarness('custom', {
  command: '/absolute/path/to/your-acp-agent', args: [],
});
const result = await harness.run({
  cwd: '/absolute/path/to/isolated/workspace', prompt: 'Explain this fixture',
  timeoutMs: 60_000,
  onEvent(event) { if (event.type === 'text') process.stdout.write(event.text); },
  // Omit onPermission to deny. A local UI may return a selected allow_once ID.
});
console.log(result.completed, result.stopReason);
```

Any `Harness` implements `id`, `run(task)` and `allowance()`. The interface makes
provider execution mockable without a provider login. Unknown allowance has an
empty window array, not zero utilization. A refusal/cancel/timeout is not success.

`sourceSnapshot` → `createWorkspace` → `collectChanges` → `readArtifact` →
`stageArtifact` is the code transport flow. `applyArtifact` is a separate explicit
operation. It applies the manifest's verified file map, not executable patch
instructions. `createPullRequest` is also separate and uses local Git/gh access.

Limits are enforced before accepting archives or allocating transfer buffers.
Peer keys are authenticated on the wire; modifying a local whitelist cannot
make other peers approve it. Never expose the private store or raw task records
through a shared HTTP endpoint.

The terminal implementation separates outgoing and incoming tasks and omits the
invite secret from ordinary view snapshots. Reveal/copy is an explicit local UI
action. Keep actual task output private when capturing your own sessions.
