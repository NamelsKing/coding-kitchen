# Coding Kitchen

<img align="right" src="docs/chef.svg" width="88" alt="Coding Kitchen chef" />

[![npm version](https://img.shields.io/npm/v/coding-kitchen)](https://www.npmjs.com/package/coding-kitchen)
[![CI](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml/badge.svg)](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml)
[![Publish npm](https://github.com/NamelsKing/coding-kitchen/actions/workflows/publish.yml/badge.svg)](https://github.com/NamelsKing/coding-kitchen/actions/workflows/publish.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Make the most of your team's coding-agent allowance.**

Coding Kitchen helps small dev teams put unused allowance to work. Send a request
to an available teammate, let their agent choose approved project context, and get
the answer and code changes back. Review and continue the recipe in a local Git
worktree.

> **P2P by design. No kitchen server to deploy or manage.** Participants discover
> each other and exchange tasks, progress and results over encrypted peer connections.

Jobs run in isolated Docker Sandboxes. A cook's credentials, personal files and
other projects stay outside the task. Team traffic is encrypted and tasks go
only to the requester and the accepting cook.

**Alpha software.** Incoming work requires the cook's approval by default.

Agent adapter APIs: **Codex · Claude Code · Cursor · Pi**. The [adapter API](docs/api.md#agent-adapters)
also lets contributors integrate another harness.

<br clear="right" />

![Two cooks use the guided app and return real Codex code changes.](docs/kitchen-demo.gif)

## Quick start

Requires **Node.js 22.20+**, npm and Git. Cooking also needs a local
Docker-compatible engine and [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/install/).
The CLI shows what's missing on first start.

```sh
npm install --global coding-kitchen
```

Open the app:

```sh
coding-kitchen
```

From here, use the app's menus. Click a choice in a compatible terminal, or use
**↑/↓** and **Enter**. **Tab** moves between fields; paste paths, invites and
prompts with **Ctrl+V** or your terminal's Paste command.

## Your first kitchen

**Chief** means the person sending work; **cook** means the teammate accepting it.
The same person can do both. A chief does **not** need a local execution backend.

### 1. Create, invite, join

Choose **Create a kitchen**, enter your name and a kitchen name. Open
**Invite & kitchen** (**i**) → **Copy private invite**, then share it privately.
Your teammate opens the app, chooses **Join a kitchen** and pastes that one invite.

<img src="docs/screenshots/invite.png" width="720" alt="In-app Invite and kitchen menu with Copy private invite selected" />

### 2. Admit your teammate

Open **Menu → Cooks & membership**, choose the applicant and confirm.
Names have public fingerprints so you can distinguish two people with the same
name. Public keys and the signed roster synchronize automatically; nobody needs
to paste a peer key. Private identity keys stay on their own computers.

<img src="docs/screenshots/approve-cook.png" width="720" alt="Named applicant admission in the app's Cooks and membership menu" />

When the initial team is ready, choose **Invite & kitchen → Lock kitchen**.
Later additions and removals need a majority of approved members, with votes
available in **Cooks & membership**.

### 3. Let cooks provide project context

A cook opens **Backend** (**b**) for requirements, isolated setup, native sign-in
and verification. Sign-in returns to the app; credentials never enter a task.

Under **Projects** (**p**), add or clone a project once, then choose **Enable
cooking from this project**. The confirmation says who may receive its committed
source. Existing requester restrictions are preserved; old snapshot permissions
do not silently enable local-source sharing. An optional project description helps
the agent distinguish several projects. Text questions and standalone files have
separate permission switches.

### 4. Write a request and send it

Choose **New recipe** (**n**), type or paste your request, and press **Enter**.
There is no mandatory project, task-type or recipient selection. Kitchen chooses
an available cook; its agent selects relevant context from projects that cook
explicitly approved, or handles the request without a project when permitted.
**Menu → Recipe options** retains explicit overrides.

<img src="docs/screenshots/new-recipe.png" width="720" alt="Single prompt field for a new recipe; project and cook selection are automatic" />

The cook selects the offer under **Incoming** and chooses **Accept & cook**.
Without a ready backend the app opens setup and starts no work. Manual pickup is
the default; automatic pickup and daily cook hours are in **Settings**.

The response identifies the selected project. Verified changes land in a private
chief-side recipe Git worktree, even without a chief checkout. An independently
matching registered chief project can be used for an explicit PR action; otherwise
export remains available. Original checkouts stay unchanged.

Cook-only source stays private to its owner and requester. Reassignment waits for
that source owner unless the chief independently has matching source. Follow-up
code stages keep the selected project and current recipe checkpoint, with fresh
agent sessions. **Enter** on a recipe opens its actions; close it when you're done.

To switch teams, choose **Invite & kitchen → Leave kitchen**. This computer
disconnects and returns to **Create / Join**. Local history, source folders,
sign-in and daily time budget remain; incoming grants start closed in the next kitchen.
There is one active kitchen at a time. Leaving does not delete anyone else's kitchen.

Advanced commands and API usage are in the [workflow reference](docs/usage.md).

## What you can do

- Send questions, code tasks or standalone-file tasks to another cook.
- Accept work manually or opt into automatic pickup with a daily time budget.
- Stream answers and receive a Git patch or verified file archive.
- Continue recipes over several stages in a chief-side Git worktree; close them when you're done.
- Review/export changes or hand unfinished work to another cook.
- Keep admission, project access and tool permissions under the cook's control.

All kitchen participants need the same protocol-compatible build.

## Documentation

- [Roadmap](ROADMAP.md)
- [Setup and project registration](docs/getting-started.md)
- [Dashboard, commands and task workflow](docs/usage.md)
- [Runtime and coding-agent setup](docs/harnesses.md)
- [Security and operational logs](docs/security.md)
- [TypeScript API](docs/api.md) · [Development and contributing](docs/development.md)

Free and [MIT licensed](LICENSE). External runtimes and agent services retain
their own terms; see [licensing and external tools](docs/licensing.md).
