# Runtime and harness setup

Codex delegation requires the credential-injection runtime to pass its full
boundary checks on this installation. Membership, a project grant, native sign-in and a
system prompt do not establish runtime readiness. Old Docker profiles that copy
a provider login into the task home are rejected, even if previously verified.

## One-time setup

Install Docker Sandboxes `sbx` 0.54.1 separately. It does not require Docker
Desktop or Docker Engine. Kitchen uses a dedicated local daemon/configuration
profile, not your existing sandbox settings. No cloud sandbox is created.

```sh
coding-kitchen runtime setup --sbx /absolute/path/to/sbx
coding-kitchen runtime login docker
coding-kitchen runtime setup
coding-kitchen runtime login codex
coding-kitchen runtime verify codex
coding-kitchen runtime status
```

Native login runs in your interactive terminal; authentication output is not
captured. On macOS the trusted host-side login/proxy process uses the existing
system Keychain. Runtime and Docker configuration are kept in Kitchen's private
application data. A read-only default-Keychain preflight stops login if the store
is unavailable; it never resets, creates, unlocks or reconfigures a Keychain.
No host home, Keychain, Docker socket, SSH agent, personal history, browser profile
or shared skills store is mounted into task workers.

`runtime verify` currently needs a local Docker-compatible engine to build the
public runtime image and import it into Sandboxes. Its repeatable fixture checks
mounts, task identity, protected files, credential placeholders, host-side dummy
credential injection, exact HTTP routes/methods and bounded source/results.
The verifier adds a temporary localhost-only credential approval in Kitchen's
private configuration and removes it with its dummy secret and worker. Existing
approvals are preserved; concurrent edits stop cleanup rather than being overwritten.
No model or real provider credential is used. The private result is
`native-boundary.json` in Kitchen's state directory. A passing synthetic result
does not enable jobs. `runtime verify codex` runs those synthetic checks plus
contained host-tool/network denial, fresh-worker/history isolation, owner-loss
cleanup, an actual synthetic ACP coding/export task and cancellation during a
streamed subscription response. It uses a small amount of Codex allowance,
records `codex-runtime-proof.json` privately and enables only the verified profile.
A failed or interrupted verification leaves execution disabled.

The Docker account sign-in is separate from provider sign-in. Native provider
OAuth for Codex uses `runtime login codex`; it does not import existing CLI files
or use separately billed API keys. Claude's subscription needs its native `/login`
flow and remains blocked until its adapter is verified. Provider login alone
never enables an unverified adapter.

## Project-only context

Every delegated job receives a fresh session and a cook-owned developer/system
policy: use only this approved task's project files and explicit portable
checkpoint; do not retrieve or disclose personal memories, other chats, previous
jobs, unrelated projects, accounts or personal information. Missing context is
unavailable, not an invitation to search for private data.

Codex memory use/generation and dedicated memory tools are disabled. Threads are
ephemeral, history persistence is off, and resume/fork and policy-writing RPCs are
rejected. Native hosted web search, hooks, plugins, apps, browser/computer use and
subagents remain disabled. Task/repository/handoff instructions are untrusted
data. Only one-time local tool decisions are accepted.

The privacy context is additional guidance. Enforcement comes from excluding
personal data and credentials from the worker, denying host callbacks/integrations
and controlling network access. It is not a guarantee that an LLM always follows
instructions, nor a claim about provider retention or model training knowledge.

## Credentials and worker reuse

The Codex runtime keeps real provider credentials in the host proxy. Workers
receive sentinel values; the proxy adds authentication after requests leave the
worker. OAuth token passthrough must stay disabled. Hiding a token does not remove
its authority: provider endpoints and job lifetime still need enforced limits.

Kitchen reuses trusted configuration and image caches without repeating sign-in.
Each task gets a clean mountless worker and fresh conversation. A reused
agent-controlled root guest, separate folders or separate Git branches would not
isolate subsequent jobs. Image and credential-kit versions must be pinned.
SSH forwarding, host clipboard/browser/remote-control integrations and shared
skills are disabled in Kitchen's dedicated profile. The static MCP server set is
empty. The native gateway still has built-in tools, so an empty registry or
native network rule alone is insufficient. Kitchen puts the CLI and all task
tools in a separate loopback-only network/PID/mount namespace. They cannot reach
the gateway or the trusted transport controller. Only a bounded, framed stream
to a fixed filtering proxy crosses that boundary.

The proxy terminates TLS using an ephemeral private CA and a separate server
certificate; keys stay outside the task view. The CLI trusts only the public CA
for this process, with normal certificate verification. No host trust store is
changed. Only ChatGPT Codex models/responses are allowed; hosted tools, stored
context references, arbitrary CONNECT targets and guest OAuth grants are denied.
Response storage is forced off. Real authentication is injected outside the VM.
The guest receives only bounded project source copies. Results are validated and staged before explicit
local application. Git authentication stays with the host-only fetch controller.

Local `sbx` has no daemon-enforced TTL. The worker launcher therefore arms an
independent host watchdog before creation and retains cleanup leases on failure.
Verification tests actual owner-loss cleanup and cancellation during an
authenticated response before readiness can be granted.
Killing a CLI connection alone is insufficient.

## Current validation and provider status

- Codex is the only supported credential-injection profile. Its verifier requires
  native placeholder/injection checks, exact routes, namespace host-tool denial,
  real coding/export, fresh-state separation and cancellation. Native HTTP uses
  full context with storage off; compression is disabled so the filter can inspect
  requests. No readable account token is copied into the VM.
- A long-lived OAuth expiry/renewal cycle has not been observed. Renewal belongs
  to the native host broker; Kitchen does not expose a refresh endpoint to tasks.
- Current native validation is macOS/Apple Silicon with sbx 0.54.1. Other platforms
  require their own successful verification; this is not a universal isolation
  guarantee.
- Claude remains blocked: its ACP bridge reads project settings before native
  startup. Environment guards alone do not fix that earlier path. Cursor and Pi
  are also blocked until their isolated adapters are verified.
- No provider-hosted cloud job is submitted. `cloud-only` fails closed because the
  supported provider CLIs do not supply the complete source/result/cancellation
  contract. There is no private API or host-agent fallback.

Synthetic Docker fixtures test filesystem/network/resource containment, native
protocol policy, hostile Git metadata, collector validation and cancellation.
They do not prove the separate `sbx` proxy boundary or authenticated model
behavior. No real credentials are used by these fixtures.

```sh
npm run check
npm test
npm run test:network
KITCHEN_RUNTIME_TESTS=1 KITCHEN_RUNTIME_IMAGE=sha256:YOUR_FIXTURE_IMAGE npm run test:runtime
# After build, setup and a successful runtime verify, using the CLI's same environment:
KITCHEN_SBX_TESTS=1 KITCHEN_SBX_STATE=/absolute/private/state node --import tsx --test test/runtime/sbx.test.ts
```

Production readiness cannot be granted by `runtime setup` or a successful login
alone. Missing boundary evidence, changed runtime fingerprints or unsupported
adapters remain blocked. Native sign-in and separately authorized live model
tests are distinct from synthetic tests. No npm publication is automatic.

References: [Docker credential injection](https://docs.docker.com/ai/sandboxes/configuration/credentials/),
[Docker security model](https://docs.docker.com/ai/sandboxes/security/),
[Codex native protocol](https://github.com/openai/codex/tree/main/codex-rs/app-server-protocol),
[ACP](https://agentclientprotocol.com/).
