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

Run `coding-kitchen` to open the app. Choose **Create a kitchen** or **Join a
kitchen**. In **Invite & kitchen**, copy the private invite; on the other computer,
paste it into Join. The creator admits the applicant by name and public
fingerprint. Keys and the signed roster synchronize automatically.

Chiefs can send work immediately. Cooks open **Backend** for requirements, isolated
setup, native sign-in and verification. A custom `sbx` path can be entered under
**Choose runtime executable**. The sign-in flow returns to the app afterwards.

Use **Projects** to add/clone a local source or allow an incoming project ID.
**New recipe** is a single prompt field. The cook’s agent selects approved local context; explicit project/type/recipient choices remain under **Menu → Recipe options**.
**Invite & kitchen → Lock kitchen** ends creator-only setup; later membership
changes use the in-app majority-vote list. **Leave kitchen** returns to Create/Join
without deleting local source, sign-in or history.

The [README walkthrough](../README.md#your-first-kitchen) shows these screens.
The commands below remain available for advanced or scripted local setup.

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

## Cook-owned automatic context

Use **Projects → project → Enable cooking from this project** to explicitly share
committed source for authorized requests. This is separate from accepting a
requester’s snapshot. Source consent is bound to the exact registration; replacing
or removing it requires fresh consent. An optional project description helps the
isolated selector choose among eligible IDs. Host paths, credentials and unrelated
projects are not part of its catalog. The selected project and immutable source
are returned privately, and the chief builds a private recipe tree from verified
files without needing to select or register a project first.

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
