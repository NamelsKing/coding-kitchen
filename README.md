# Coding Kitchen

<img align="right" src="docs/chef.svg" width="88" alt="Coding Kitchen chef" />

[![npm version](https://img.shields.io/npm/v/coding-kitchen)](https://www.npmjs.com/package/coding-kitchen)
[![CI](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml/badge.svg)](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml)
[![Publish npm](https://github.com/NamelsKing/coding-kitchen/actions/workflows/publish.yml/badge.svg)](https://github.com/NamelsKing/coding-kitchen/actions/workflows/publish.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Make the most of your team's coding-agent allowance.**

Coding Kitchen helps small dev teams put unused allowance to work. Send a task
to an available teammate, get the answer and code changes back, then review and
continue the recipe in a local Git worktree.

> **P2P by design. No kitchen server to deploy or manage.** Participants discover
> each other and exchange tasks, progress and results over encrypted peer connections.

Jobs run in isolated Docker Sandboxes. A cook's credentials, personal files and
other projects stay outside the task. Team traffic is encrypted and tasks go
only to the requester and the accepting cook.

**Alpha software.** Incoming work requires the cook's approval by default.

Agent adapter APIs: **Codex · Claude Code · Cursor · Pi**. The [adapter API](docs/api.md#agent-adapters)
also lets contributors integrate another harness.

<br clear="right" />

![Three cooks exchange tasks and return real code changes.](docs/kitchen-demo.gif)

## Quick start

Requires **Node.js 22.20+**, npm and Git. Cooking also needs a local
Docker-compatible engine and [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/install/).
The CLI shows what's missing on first start.

```sh
npm install --global coding-kitchen
```

Run `coding-kitchen doctor` to check local requirements.

## Your first kitchen

The examples below use Alex and Sam. **Chief** means the person requesting work;
**cook** means the teammate accepting it. The same person can do both.

### 1. Create a kitchen and share its invite

```sh
coding-kitchen create "Small Team Kitchen" --name Alex --harness codex
coding-kitchen start
```

Press **i** to open **Invite**, then **c** to copy the private invite. Send it to
your teammate privately. One invite is enough; there is no kitchen server to set up.

<img src="docs/screenshots/invite.png" width="720" alt="Invite screen: press i to open it, then c to copy the hidden private invite" />

Sam joins from another computer:

```sh
coding-kitchen join 'CK1.…' --name Sam --harness codex
coding-kitchen start
```

### 2. Approve your teammate

On Alex's dashboard, press **Tab** until **Cooks** is selected, use **↑/↓** to
select Sam, then press **a** to approve. Sam can now communicate with the kitchen.
When everyone has joined, type **`/lock`** and press **Enter**. Later membership
changes require a majority of approved cooks.

<img src="docs/screenshots/approve-cook.png" width="720" alt="Cooks panel with Sam awaiting admission and the a approve selected cook shortcut below" />

### 3. Choose a project and let a cook accept work

On Alex's computer, register the project once:

```sh
coding-kitchen project add parser /absolute/path/to/parser --branch main
```

On Sam's computer, complete [runtime setup](docs/harnesses.md) with Sam's own
sign-in. In Sam's dashboard, allow work from Alex for that project:

```text
/project allow ALEX_KEY parser
```

Replace `ALEX_KEY` with Alex's public cook key from `coding-kitchen status`.
Admission and permission to run tasks are separate. For text-only questions, use
`/questions ALEX_KEY on`; [project policy](docs/usage.md#cook-project-policy)
covers the other permissions.

In Alex's dashboard, submit **`/use parser`**, then **`/to SAM_KEY`** (Sam's public
cook key). Press **n**, write a task and press **Enter**. Sam selects it under
**Incoming** and presses **a** to accept or **d** to decline. Automatic pickup
is optional under **s → Settings**.

<img src="docs/screenshots/accept-recipe.png" width="720" alt="Sam's Incoming list with Handle empty parser input selected and a accept or d decline shortcuts" />

Once accepted, the prompt and committed source go privately to Sam. Progress and
the final response return to Alex. Verified code changes land in the recipe's
own Git worktree; conflicts stay ready for review. Alex's original checkout
stays unchanged. Use **v**
for **Response / Result**, **f** for a follow-up in the same recipe, and **x**
to close it when the work is finished. Exporting or creating a PR remains an
explicit action; see [the complete workflow](docs/usage.md).

## What you can do

- Send questions, code tasks or standalone-file tasks to another cook.
- Accept work manually or opt into automatic pickup with a daily time budget.
- Stream answers and receive a Git patch or verified file archive.
- Continue recipes over several stages in a chief-side Git worktree; close them when you're done.
- Review/export changes or hand unfinished work to another cook.
- Keep admission, project access and tool permissions under the cook's control.

## Documentation

- [Roadmap](ROADMAP.md)
- [Setup and project registration](docs/getting-started.md)
- [Dashboard, commands and task workflow](docs/usage.md)
- [Runtime and coding-agent setup](docs/harnesses.md)
- [Security and operational logs](docs/security.md)
- [TypeScript API](docs/api.md) · [Development and contributing](docs/development.md)

Free and [MIT licensed](LICENSE). External runtimes and agent services retain
their own terms; see [licensing and external tools](docs/licensing.md).
