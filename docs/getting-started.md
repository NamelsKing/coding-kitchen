# Getting started

Run `coding-kitchen doctor` to check local requirements. The initial start flow
shows the same checklist. It does not install tools or sign you in. A requester
can create/join and send work without running a local cook.

## Install and start

Requires Node **22.20+**, npm and Git. The credential runtime integration targets
Docker Sandboxes **0.54.1**, a separate `sbx` installation; npm does not install it.
Building and verifying Kitchen's runtime image also needs a local Docker-compatible
Linux engine. Docker Desktop is optional; see [licensing](licensing.md).
Follow Docker Sandboxes’ platform requirements when installing the runtime.

```sh
npm install --global coding-kitchen
coding-kitchen --help
```

Create a kitchen, then start it:

```sh
coding-kitchen create "Small Team" --name Alex --harness codex
coding-kitchen runtime setup
coding-kitchen runtime login docker
coding-kitchen runtime setup
coding-kitchen runtime login codex
coding-kitchen runtime verify codex
coding-kitchen runtime status
coding-kitchen start
```

Share the printed **private invite** with your team. On another machine:

```sh
coding-kitchen join 'CK1.…' --name Sam --harness codex
coding-kitchen start
```

On the creator's dashboard, open **Cooks**, select the waiting teammate and
press **a** (or use `/admit COOK_KEY_PREFIX`). Each machine that accepts work
also completes the runtime setup, native sign-in and verification above using
its own account.

Starting without a saved kitchen offers create/join interactively. The global
installation puts `coding-kitchen` on PATH; `kitchen` is a compatible alias.
Update with `npm install --global coding-kitchen@latest`. For source builds,
see [contributing](development.md).

Use `runtime setup --sbx /absolute/path/to/sbx` if it is not on PATH. Run native
login yourself in an interactive terminal; Kitchen does not capture login codes
or import your existing CLI authentication. On macOS, the trusted host proxy uses
the existing system Keychain; Kitchen never resets it. Runtime/Docker settings
remain separate, and no host home or credential store is mounted into a task.
Setup alone does not enable execution. See [runtime setup and limits](harnesses.md).
`runtime verify` builds/imports the trusted image using a local Docker-compatible
engine and tests a mountless worker with a temporary synthetic credential. It
does not call a model or establish OAuth/provider readiness.
`runtime verify codex` additionally checks host-tool denial, fresh workers,
owner-loss cleanup, a synthetic code edit/export and cancellation during a real
subscription response. It uses a small amount of CLI allowance. Only a complete
pass enables Codex; changed runtime code, images or credential bindings block it
again. These are separate from the cook's per-requester project grants.

## Register a project once

```sh
coding-kitchen project add parser /absolute/path/to/parser --branch main
coding-kitchen project list
coding-kitchen project sync parser
```

The pinned remote defaults to `origin`; choose another with `--remote NAME`.
Use `--local` to work from the committed local branch without a network fetch.
In the dashboard, `/use parser` selects the registered source for outgoing tasks.
New tasks fetch the pinned branch into private metadata and receive an exact
committed snapshot. Your working branch and uncommitted files stay untouched.
No Git credentials, SSH-agent socket, original `.git`, hooks or untracked files
are sent to a cook. Each recipe starts in its own chief-side Git worktree. Follow-up stages use its
latest checkpoint rather than changing the original checkout.
Registration does not grant incoming work. On the accepting cook's dashboard,
allow this requester and project before sending the first Code task:

```text
/project allow REQUESTER_KEY parser
```

Replace `REQUESTER_KEY` with the chief's public key from `coding-kitchen status`.
For text questions, the separate grant is `/questions REQUESTER_KEY on`.
See [cook project policy](usage.md#cook-project-policy) for revocation and Files grants.
 `/sync parser` refreshes explicitly, and `project remove parser` removes
the registration without deleting the original repository or staged results.

To clone into a new chosen folder first:

```sh
coding-kitchen project clone parser https://github.com/team/parser.git /absolute/new/folder --branch main
```

The destination must not exist. Use `/use parser`, then send the task. `f` sends
a follow-up stage; `x` closes an inactive recipe. See [the workflow](usage.md).
