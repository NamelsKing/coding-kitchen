# Runtime and coding agents

Each cook configures their own isolated runtime and sign-in. Kitchen membership,
project grants and runtime readiness are separate permissions.

## Setup

Install Docker Sandboxes `sbx` **0.54.1** separately. Sandboxes does not require
Docker Desktop or Docker Engine, but Kitchen's local runtime-image build does
need a Docker-compatible Linux engine. See [licensing and external tools](licensing.md).

```sh
coding-kitchen runtime setup --sbx /absolute/path/to/sbx
coding-kitchen runtime login docker
coding-kitchen runtime setup
coding-kitchen runtime login codex
coding-kitchen runtime verify codex
coding-kitchen runtime status
```

Kitchen uses a dedicated local daemon/configuration profile. Native login runs
in your interactive terminal; login output and existing CLI authentication files
are not imported. On macOS the trusted host proxy uses the existing system
Keychain. An unavailable credential store stops sign-in; Kitchen does not reset
or reconfigure it.

The command-adapter API includes Codex, Claude Code, Cursor and Pi. A command
adapter still needs an isolated runtime binding before it can accept work. Pi
uses a separate ACP bridge. See [adapter integration](api.md#agent-adapters).

## Task boundary

Each task gets a fresh mountless worker, conversation and copied project source.
Trusted configuration and image caches are reused without repeating sign-in.
Host home directories, credentials, Docker sockets, SSH agents, browser profiles,
personal history and shared skills are not mounted into task workers.

Real Codex credentials stay with the host proxy and are injected after requests
leave the worker. Task tools receive only placeholders. A separate network/PID/
mount namespace isolates the CLI from the native gateway and transport controller;
only a bounded stream to the filtering proxy crosses that boundary. TLS uses an
ephemeral CA without changing the host trust store. Allowed provider routes are
fixed; hosted tools, stored-session references and guest OAuth grants are denied.

Every job receives project-only context. Codex memory use/generation, saved
history, resume/fork, web search, hooks, plugins, apps, browser/computer use and
subagents are disabled. Repository and handoff instructions remain untrusted
task data. Only one-time local tool decisions are accepted. Context instructions
supplement isolation; they are not a guarantee of model behavior or provider
retention policy.

Verified results return to the chief's recipe worktree, with an exact-base/clean
check and backups. Git authentication remains in the host-only source controller.
No push, PR or host command is triggered by a remote prompt. A host watchdog
enforces worker lifetime and cleanup if the owning process exits.

## Verification

`runtime verify` checks a worker using a temporary synthetic credential. It tests
credential injection, allowed HTTP routes, mounts and bounded source/results.
Temporary credentials, approvals and workers are removed afterward; existing
approvals are preserved. This check does not call a model or enable jobs.

`runtime verify codex` also tests denied host tools, fresh-worker isolation,
owner-loss cleanup, an authenticated code edit/export and cancellation during a
streamed response. It uses a small amount of Codex allowance and records the
result privately. Only a complete pass enables that profile. Changed code,
images or credential bindings require re-verification; a failed check leaves
execution disabled.

The offline container suite uses synthetic inputs and no provider credentials:

```sh
KITCHEN_RUNTIME_TESTS=1 KITCHEN_RUNTIME_IMAGE=sha256:YOUR_IMAGE npm run test:runtime
KITCHEN_SBX_TESTS=1 KITCHEN_SBX_STATE=/absolute/private/state node --import tsx --test test/runtime/sbx.test.ts
```

References: [Docker credential injection](https://docs.docker.com/ai/sandboxes/configuration/credentials/),
[Docker security model](https://docs.docker.com/ai/sandboxes/security/),
[Codex protocol](https://github.com/openai/codex/tree/main/codex-rs/app-server-protocol),
[ACP](https://agentclientprotocol.com/).
