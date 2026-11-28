# Coding Kitchen

[![version](https://img.shields.io/badge/version-0.1.0-yellow)](package.json)
[![CI](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml/badge.svg)](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml)
[![npm](https://img.shields.io/badge/npm-not%20published-lightgrey)](package.json)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

You're out of agent allowance. A teammate still has plenty. Pass them a recipe.

Coding Kitchen is a terminal app for small, trusted development teams to delegate
coding tasks through their own local **Codex, Claude Code, Cursor or Pi** CLI.
The accepting teammate runs the task; you receive the streamed answer and, for
code, a verified change archive to review and test locally.

**Early alpha.** No account sharing, hosted task server or shared GitHub credentials.
This delegates work to a teammate's CLI; it does not move credits between accounts.

![Two dashboard states: a teammate cooking a task, then verified changes ready for local review. Uses mocked demo data.](docs/kitchen-demo.gif)

The GIF is the actual dashboard's reproducible **mock demo**, not a live provider run.

## Run

Requires Node **22.20+**, npm, Git and a supported CLI already installed and signed
in on each cook's machine. Initial platform support: macOS and Linux.

```sh
git clone https://github.com/NamelsKing/coding-kitchen.git
cd coding-kitchen
npm ci
npm run build
node dist/cli.js --help
```

Create a kitchen, then start it:

```sh
node dist/cli.js create "Small Team" --name Alex --harness codex
node dist/cli.js start
```

Share the printed **private invite** with your team. On another machine:

```sh
node dist/cli.js join 'CK1.…' --name Sam --harness claude
node dist/cli.js start
```

Starting without a saved kitchen offers create/join interactively. `npm link`
optionally makes the same commands available as `kitchen`. This package has not
been published to npm; there is no `npx` install or automatic publishing workflow.

## Cook together

The right panel lists cooks and people waiting for admission. The creator uses
`/admit KEY_PREFIX` to approve each initial cook. `/lock` closes setup. After
locking, admissions/removals need a strict majority of **all** approved keys,
including offline cooks. Any approved cook can propose a membership change.

Type a question at the bottom. Coding recipes use a clean committed repository:

```text
/repo /absolute/path/to/my-project
/title Fix empty-input handling
Fix the parser when the input is empty. Add a regression test.
```

Coding Kitchen chooses an available cook, preferring disclosed remaining
allowance and randomizing ties. Hidden or unavailable allowance stays unknown.
If nobody is available, the recipe stays on the menu; `/offer RECIPE COOK`
assigns it or another cook can `/claim RECIPE`.

- **Accept locally:** `/accept RECIPE` or `/decline RECIPE`. Acceptance permits
  the requester to send the private prompt/source and start a fresh CLI session.
  Manual acceptance is the default; `/auto on` opts this cook into automatic pickup.
- **Tool decisions:** review the local tool prompt, then `/allow` once or `/deny`.
  Unanswered requests expire. Remote users cannot grant durable tool permissions.
- **Review changes:** `/show RECIPE` selects the response. Returned archives are
  verified and staged under your private state directory. Your checkout is untouched.
- **Apply explicitly:** inspect the staged files and manifest, then `/apply RECIPE yes`.
  HEAD must still match the original base and the checkout must be clean. Original
  file copies are retained under private `backups/`. Run your own tests.
- **Open a PR:** `/pr RECIPE yes` creates a `kitchen/…` branch, commits only recipe
  paths, pushes to your `origin` and invokes your own `gh pr create`. It refuses
  unrelated changes. The requester authors the commit; no invented co-author identity.
- **Handoff:** `/handoff RECIPE` stops the current cook and returns current files,
  partial patch and a progress note. Then `/offer RECIPE NEXT_COOK` starts a fresh
  session from that checkpoint. After a disconnect, only the last received
  checkpoint is recoverable; otherwise it starts from the original snapshot.
- **Cancel:** `/cancel RECIPE` invalidates the attempt. Late results cannot replace
  it. A disconnected remote process may take time to stop; cancellation does not
  claim to erase work already received by a teammate.

`/question` switches back to text-only tasks. `/share-title on` opts into showing
the next recipe title to other approved cooks; titles are private by default.
`/limits on` discloses allowance; `/harness codex|claude|cursor|pi` switches an idle
cook. `/usage`, `/invite`, `/suggest FULL_KEY NAME`, `/remove KEY`, `/vote ID yes|no`,
`/help` and `/quit` cover the remaining controls. ID prefixes must be unambiguous.

## Privacy and trust

- Hyperswarm discovers peers. Authenticated Noise connections encrypt traffic;
  pinned creator signatures and membership certificates authorize each cook.
  Possession of an invite alone does **not** approve a key.
- Prompt, source, output and archives go only to the requester and accepting
  cook. Other approved cooks receive limited status metadata and explicitly
  shared titles. Hyperswarm is not used as a public payload broadcast channel.
- A source snapshot contains committed regular files, not `.git`, remotes or
  GitHub credentials. Review the repository for secrets before sending it.
  Current bounds: **512 files, 4 MiB per file, 16 MiB per archive**. Symlinks,
  submodules, unsafe paths and oversized snapshots are rejected.
- Local identity and task history are private files outside the source checkout,
  under `$XDG_DATA_HOME/coding-kitchen` or `~/.local/share/coding-kitchen`.
  `--state PATH` / `CODING_KITCHEN_HOME` override this location. One process and
  one active kitchen per state directory. Keep that directory private.
- Cooks must be trusted. A task workspace is **not** an OS sandbox. The selected
  CLI's own protections apply. Revocation stops future authorized traffic; it
  cannot erase past plaintext or prevent an already accepted tool from running.
- Governance is deliberately simple: one durable ballot per epoch. Split votes
  or an absent majority can stall membership changes; conflicting valid
  certificates freeze governance. There is no automatic quorum reduction or
  claim of Byzantine consensus. Don't experiment with membership on a critical team.

See [harness setup and truthful allowance support](docs/harnesses.md). Codex has
a documented idle quota reader; other providers currently show **unknown**.
Peer-disclosed allowance is self-reported, not an attestation.

## Development and tests

```sh
npm run check
npm test
npm run test:network
npm run dev -- demo                 # actual TUI, mocked data, no network/model
npm run test:live -- --allow-live codex
npm run test:live:recipe -- --allow-live  # one real Codex code task, synthetic source
```

CI runs deterministic mocks and a loopback Holepunch testnet. It never calls a
model. Live checks are opt-in and use your existing local CLI account. Missing
CLI/sign-in and refusal are reported as failures. No keys or login tokens are
copied to another cook. See the [TypeScript API](docs/api.md).

`npm run demo:frames` renders the same dashboard for documentation. With FFmpeg
installed, the two `.local/demo-frames/*.png` frames can be assembled into the
README GIF. Demo data is explicitly mocked; it is never recorded as real activity.

MIT licensed.
