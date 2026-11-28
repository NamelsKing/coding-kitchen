# Runtime and harness setup

Execution starts disabled. Kitchen membership, project grants, a working directory
and a system prompt do not enable a CLI. A cook needs a verified runtime, its own
separate container login, a project/requester grant and local task acceptance
(unless that cook explicitly enabled automatic pickup).

## Local container

Install a Docker-compatible engine yourself, using Linux containers. npm installs
application dependencies, not a container engine. On macOS, an existing engine
such as Docker Desktop or OrbStack can be used. The current confinement evidence
is from macOS/Apple Silicon; Linux/Windows behavior is not claimed as tested.

After `npm ci`, `npm run build` and `npm link --offline --ignore-scripts`:

```sh
coding-kitchen runtime setup
coding-kitchen runtime login codex
coding-kitchen runtime status
coding-kitchen start
```

Setup builds only `runtime/`, with a digest-pinned base image and locked CLI/bridge
packages. It performs synthetic filesystem, identity, resource, egress, native
protocol, logging and watchdog probes. No provider login or model request occurs.
Readiness binds the image ID, runtime-code fingerprint, engine version and host
platform. A change invalidates readiness; rebuild and rerun setup.

Run login yourself in a real terminal. Native device/browser authentication occurs
inside the container. The app does not capture its codes, extract host credentials
or mount the normal home/keychain. Only the dedicated provider credential file is
preserved in a root-only named Docker volume tied to the local kitchen identity.
Fresh job homes are ephemeral; hooks, settings, caches and transcripts are not
copied back. Authentication and provider model/tool tests remain distinct from
synthetic confinement checks. A CLI must be able to use its own dedicated login;
this is not a claim that a compromised CLI cannot read that login. Docker and its
administrator are trusted.

Each task uses UID 1000 with no effective capabilities. The immutable supervisor
has only the capabilities needed to own copies and stop task processes. Limits:
2 CPUs, 1 GiB RAM with no extra swap, 128 processes, 256 MiB workspace, 128 MiB
home, 64 MiB temp and 16 MiB private runtime data. Root is read-only, privilege
growth is disabled and Docker's default seccomp remains enabled. No host folders,
Docker/SSH sockets, host PID/network namespace or published ports are used.
A guest watchdog ends the container even if the host app disappears. Normal tasks
last at most one hour, plus a bounded collection window.

Input/output is copied through bounded JSON, not host mounts or remote tar
extraction. Collection stops all task-user processes, including detached children,
then checks paths, file types, hardlinks, symlinks, nesting, entry count and byte
limits. Git metadata used for collection is outside the editable tree, with clean
configuration and no hooks/external filters. Received diffs are rebuilt from the
verified file map. A rejected export cannot become a successful task result.
Ignored build output is not exported; special files/links anywhere outside `.git`
still reject collection. Keep workspaces small (at most 4,096 filesystem entries,
512 exported files, 4 MiB/file and 16 MiB total exported data).

Network uses an isolated internal bridge plus a separate, non-forwarding CONNECT
proxy. Tasks have no direct internet/LAN/metadata route or external DNS. The proxy
accepts exact provider hostnames on port 443, rejects non-public IPv4 results and
pins the checked address. IPv6 destinations, arbitrary dependencies and additional
services are unavailable. CONNECT tunnels remain opaque TLS; this is not a general
application-layer data-loss prevention system. DNS/connect failures fail closed.
Docker logging is disabled; CLI scratch logs vanish with the bounded job home.
Operational app logs remain content-free and rotate as described in the README.

## Provider status

- **Codex:** first container profile. Pinned CLI and ACP bridge, fresh session,
  fixed cook-owned instructions, untrusted project/handoff data, hooks/plugins/
  apps/browser/computer-use integrations disabled. The native app-server uses
  documented `externalSandbox` for turns: Docker supplies the actual boundary,
  without weakening the container or adding dangerous CLI flags. Local human
  approvals remain enabled; only one-time ACP decisions are accepted. Setup
  verifies native command execution and ACP initialization without a model.
  Authenticated model/tool coverage requires the separate opt-in live check.
- **Claude Code:** installed in the image for separate native login, but execution
  is blocked. Its bridge reads project settings before native startup; the strict
  native wrapper alone does not prove customization isolation. No unsafe fallback.
- **Cursor / Pi:** blocked pending pinned, isolated adapter verification. A host
  executable or bridge installation never enables them automatically.

Container account allowance is **unknown**. The host Codex rate-limit reader is
still an API helper, but its values are not assigned to a different container
account. Unknown is not zero or unlimited. `/hours` remains an independent daily
runtime budget. Tasks use 15-minute defaults and a finite one-hour maximum.

## Cloud preference

`runtime mode cloud-preferred` is the default. `cloud-only` refuses local execution;
`container` requires the local verified profile. No cloud job is submitted by this
version. Official Codex cloud commands support submission/status/list/diff, but do
not provide this application's full committed-snapshot, streamed/final answer,
independent-file and remote-cancellation contract. Claude's documented cloud CLI
also lacks the complete lifecycle. Killing a local submit process is not cloud
cancellation. There is no private website API or host-controller fallback.

Written project/system rules are an extra layer, never the OS boundary. The app
frames remote prompts, source instructions and portable handoffs as untrusted
data. They cannot change cook policy, runtime configuration or persistent grants.

Cloud-only guard tests verify denial before runtime-state access or local command
invocation, including provider switches, malformed untyped modes, automatic/manual
pickup and forged task input. They are not penetration tests of a provider's cloud
deployment: no cloud task is submitted. Unknown modes fail closed rather than
selecting a local fallback.

Additional local attack probes attempt UID/GID escalation, supervisor/protected
volume reads, host-file/environment access, native project hooks/MCP/notify
overrides, excessive processes and workspace growth beyond the tmpfs quota. They
use synthetic canaries and disposable runtime resources, never real credentials.
This tests concrete OS and startup boundaries without a model. Authenticated
provider tool behavior and LLM prompt-injection resilience need separate live tests.

## Verification

```sh
npm run check
npm test
npm run test:network
KITCHEN_RUNTIME_TESTS=1 KITCHEN_RUNTIME_IMAGE=sha256:YOUR_VERIFIED_IMAGE npm run test:runtime
npm run test:live -- --allow-live codex
```

CI uses mocked harnesses and an encrypted loopback DHT testnet; it never signs in
or calls a model. Runtime tests are opt-in and use synthetic files/processes. Live
checks require the separately authenticated profile and consume its allowance;
missing authentication, refusal and timeout fail rather than becoming empty
success. The historical showcase recorder remains blocked pending its migration.

References: [Codex external-sandbox protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/permissions.rs),
[Codex cloud commands](https://github.com/openai/codex/blob/main/codex-rs/cloud-tasks/src/cli.rs),
[Claude cloud behavior](https://code.claude.com/docs/en/claude-code-on-the-web),
[ACP](https://agentclientprotocol.com/).
