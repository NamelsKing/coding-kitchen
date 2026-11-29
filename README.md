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

### 3. Set up a project and cook

On the chief's computer, open **Projects** (**p**) → **Add existing project folder**
or **Clone a project into a new folder**. Choose a short project ID and paste the
local folder. New code recipes use its committed source and a dedicated recipe
Git worktree; your original checkout stays unchanged.

A cook opens **Backend** (**b**) for the requirement check, isolated runtime setup,
native sign-in and verification. These are app actions. Sign-in temporarily uses
the terminal, then returns to the app; credentials never enter a task.

Under **Projects**, enable cooking for the agreed project ID. A cook can use
**Allow incoming project by ID** without maintaining another checkout: source
arrives privately from the chief after acceptance. Text questions and standalone
files have their own switches. Member-specific restrictions are under
**Cooks & membership → name → Incoming access**.

### 4. Send, review, continue

Choose **New recipe** (**n**) → task type → project → cook, then type or paste your
request. An optional shared title is the only task text visible to other members.
The cook selects the offer under **Incoming**, presses **Enter**, and chooses
**Accept & cook**. If the backend isn't ready, the app offers setup and starts no work.
Manual pickup is the default; automatic pickup and daily cook hours are in **Settings**.

<img src="docs/screenshots/accept-recipe.png" width="720" alt="Recipe actions with Accept and cook selected in the terminal app" />

Progress and the final response return privately. Verified changes land in the
recipe worktree; conflicts wait for review. **Enter** on a recipe opens follow-up,
export, reassignment and closing actions. Continue through several stages and
close the recipe when you're done. Creating a PR remains an explicit local action.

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

## Documentation

- [Roadmap](ROADMAP.md)
- [Setup and project registration](docs/getting-started.md)
- [Dashboard, commands and task workflow](docs/usage.md)
- [Runtime and coding-agent setup](docs/harnesses.md)
- [Security and operational logs](docs/security.md)
- [TypeScript API](docs/api.md) · [Development and contributing](docs/development.md)

Free and [MIT licensed](LICENSE). External runtimes and agent services retain
their own terms; see [licensing and external tools](docs/licensing.md).
