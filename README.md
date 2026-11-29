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
coding-kitchen
```

Create a kitchen or join with your team's invite. Run `coding-kitchen doctor`
for the checklist; follow [setup](docs/getting-started.md) for native sign-in,
runtime configuration and your first task. Source builds and release instructions
are in [contributing](docs/development.md).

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
