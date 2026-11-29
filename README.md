# Coding Kitchen

<img src="docs/logo.svg" width="102" alt="Chef's hat with a C" />

[![version](https://img.shields.io/badge/version-0.1.0-yellow)](package.json)
[![CI](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml/badge.svg)](https://github.com/NamelsKing/coding-kitchen/actions/workflows/ci.yml)
[![npm](https://img.shields.io/badge/npm-not%20published-lightgrey)](package.json)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

You're out of agent allowance. A teammate still has plenty. Pass them a recipe.

Coding Kitchen is a terminal app for small, trusted development teams to delegate
coding tasks through their own coding CLI accounts.
The accepting teammate runs the task; you receive the streamed answer and, for
code, a verified change archive to review and test locally.

**Early alpha. Codex requires verified runtime setup.** A host-side credential
proxy keeps the provider login outside delegated tools. Run the bounded
`runtime verify codex` checks before accepting work; sign-in alone cannot enable
jobs. Old copied-login profiles are rejected. Claude, Cursor and Pi remain
blocked pending their adapter checks. Cloud-only mode also fails closed.

No account sharing, hosted task server or shared GitHub credentials.
This delegates work to a teammate's CLI; it does not move credits between accounts.

![Live local Codex workflow: invite Mia, Sam and Leo, approve cooks, configure pickup and receive verified code.](docs/kitchen-demo.gif)

Earlier prototype recording from **three local peer processes with real Codex work**:
invite → admission → settings → incoming task → returned code. Mia, Sam and Leo
are aliases on one machine using the existing local account, not separate
allowance pools. Captures are edited for time; the invite stays hidden. This
recording predates the credential-injection runtime.

## Run

Requires Node **22.20+**, npm and Git. The credential runtime integration targets
Docker Sandboxes **0.54.1**, a separate `sbx` installation; npm does not install it.
Offline Docker fixtures additionally need a Docker-compatible Linux engine.
Current native verification is on macOS/Apple Silicon; other platforms are not
yet verified.

```sh
git clone https://github.com/NamelsKing/coding-kitchen.git
cd coding-kitchen
npm ci
npm run build
npm link --offline --ignore-scripts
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

Starting without a saved kitchen offers create/join interactively. The local npm
link installs `coding-kitchen` on PATH; `kitchen` remains a compatible alias.
Keep the checkout in place while using the link. This package has not
been published to npm; there is no `npx` install or automatic publishing workflow.

Use `runtime setup --sbx /absolute/path/to/sbx` if it is not on PATH. Run native
login yourself in an interactive terminal; Kitchen does not capture login codes
or import your existing CLI authentication. On macOS, the trusted host proxy uses
the existing system Keychain; Kitchen never resets it. Runtime/Docker settings
remain separate, and no host home or credential store is mounted into a task.
Setup alone does not enable execution. See [runtime setup and limits](docs/harnesses.md).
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
are sent to a cook. Existing tasks and handoffs keep their original base.
Registration does not grant incoming work; requester/project permissions remain
separate. `/sync parser` refreshes explicitly, and `project remove parser` removes
the registration without deleting the original repository or staged results.

## Cook together

**Outgoing** shows work you requested and its accepting cook. **Incoming** shows
offers, tasks you are executing, and available work from other cooks. The right
panel lists cooks and people waiting for admission.

Use **Tab / ← →** to choose a panel and **↑ ↓** to select a row. Press **n** to
write a task, **/** for a command, and **Esc** to return to navigation. Ordinary
letters never invoke shortcuts while you are typing.

Paste with your terminal’s normal shortcut (**Cmd+V** on macOS, typically
**Ctrl+Shift+V** on Linux), or **Ctrl+V** to read the local clipboard directly.
Pasting opens the composer, preserves multiline text and inserts at the cursor;
**Enter** submits only after you review it. Input is limited to 128 KiB encoded.
Use terminal selection and its Copy command (**Cmd+C** on macOS) to copy text.
**Ctrl+C exits the kitchen**; it is not the terminal Copy shortcut.

Task tables show **3–10 rows each**, fitted to terminal height: 5 rows in a
40-line terminal, 7 at 44 lines, and 10 from 50 lines. The Cooks window also fits
the available height, up to ten cooks. Each window shows its visible range and
total count. This is a viewport, not a task-count limit.

Arrows move one row and scroll only at a visible edge. **Page Up/Down** moves a
page; **Home/End** selects the first/last row. Selection stays on the same task
when new tasks arrive or the terminal is resized. **Ctrl+↑/↓** scrolls the wrapped
output of the selected task; **Ctrl+Home/End** goes to its beginning/end.
The minimum terminal is **76 columns × 36 rows**. Smaller windows show a resize
hint. Local recipe history currently holds up to **256 records** per instance;
that storage limit is separate from the on-screen windows.

On an incoming offer, **a** accepts and **d** declines; **c** claims available
work. Select a cook and press **Enter** to address your next task to them.
`/to COOK_PREFIX` does the same; `/to auto` restores automatic selection.

Press **s** for Settings: selected CLI, manual/automatic pickup, allowance
disclosure, title visibility, source repository, allowance refresh, daily cook
hours and requester recovery. CLI, pickup, allowance, hours and recovery persist locally; source/title/destination
choices apply to the current session.

Press **i** for Invite. The private invite is hidden by default: **c** copies it
locally and **v** reveals/hides it. New peers still need admission. In Cooks,
select a waiting cook and press **a**, or use `/admit KEY_PREFIX`.
`/lock` closes setup. After
locking, admissions/removals need a strict majority of **all** approved keys,
including offline cooks. Any approved cook can propose a membership change.

Press **n** to type a question at the bottom. Coding recipes use a clean committed repository:

```text
/repo /absolute/path/to/my-project
/project parser
/title Fix empty-input handling
Fix the parser when the input is empty. Add a regression test.
```

For independent outputs such as images, switch to **Files** mode. The cook gets
an empty task folder; outputs return as a verified tar, accompanied by the agent’s
response. Code mode returns a complete Git diff including new/binary files,
deletions and executable modes. Text questions return only the response.

```text
/files
Create the requested files in this task folder.
/question
```

The task detail panel has **Response / Result** views (**v** toggles). Response
shows the cook’s answer, task state and delivery receipt. Result shows the Git
diff preview or returned filenames. **e** prepares `/export ID NEW_DIRECTORY`:
local export saves `response.txt` plus `changes.patch` or `files.tar`. It creates
a new directory and refuses to overwrite one. Export never applies remote files
to your project.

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
  session from that checkpoint. A cook that becomes unreachable can be reassigned;
  only the last received checkpoint is recoverable, otherwise the new cook starts
  from the original source. Each reassignment uses a fresh attempt.
- **Cancel:** `/cancel RECIPE` invalidates the attempt. Late results cannot replace
  it. A disconnected remote process may take time to stop; cancellation does not
  claim to erase work already received by a teammate.

`/question` switches back to text-only tasks. `/share-title on` opts into showing
the next recipe title to other approved cooks; titles are private by default.
`/limits on` discloses provider allowance and donated time; `/harness codex|claude|cursor|pi` switches an idle
cook. `/config`, `/usage`, `/invite`, `/suggest FULL_KEY NAME`, `/remove KEY`, `/vote ID yes|no`,
`/help` and `/quit` cover the remaining controls. ID prefixes must be unambiguous.

## Cook hours and recovery

`/hours unlimited` is the default. `/hours 4` donates up to four hours of task
runtime per local day, across all requesters; `/hours 0` stops new starts.
Fractions are supported. Idle online time does not count. The running task is
allowed to finish even if it crosses the budget; the next one waits. Normal
cancellation and finite task timeouts still apply. Usage is checkpointed locally,
uses the saved cook timezone and survives restart; process downtime is not billed.
Provider limits and this budget are independent. A provider with unknown/no quota
can still contribute time; unknown quota is never reported as zero.

Participants exchange private task pings every 30 seconds. Three consecutive
misses mark a peer unavailable; one socket disconnect does not cancel work.
Requester recovery defaults to `/recovery manual`. `/recovery auto` can offer the
task to another available cook using a fresh attempt; that cook still applies
its own manual/automatic acceptance policy. Reassignment can duplicate work that
an unreachable cook has already started, so automatic recovery is opt-in.

If the requester goes away, the cook finishes and saves its response/artifact
locally. Delivery retries on reconnection and after restart until acknowledged.
Retries do not duplicate results, and superseded attempts cannot replace current
work. Membership revocation is separate from liveness and stops unauthorized
activity immediately. Restarting an interrupted model run never silently resumes it.
Kitchen wire protocol is **v3**; upgrade all peers together. Existing saved settings
and code artifacts remain readable.

## Cook project policy

Incoming work is **denied by default**, including after upgrading older settings.
Kitchen admission permits communication; each cook separately approves work.
Code grants match both the authenticated requester's key and an opaque project
ID. IDs are labels, never paths on the cook's machine. The source still arrives
as an untrusted snapshot in a fresh task workspace.

On the cook, using the requester's displayed key:

```text
/project allow REQUESTER_KEY parser
/questions REQUESTER_KEY on
/file-tasks REQUESTER_KEY on
/projects
/project deny REQUESTER_KEY parser
```

On the requester, `/repo PATH` plus `/project parser` selects the outgoing Code
project. Granting `parser` does not grant Questions/Files or another requester's
`parser` task. A requester can mislabel its code; an ID is not content attestation.
The label stays in the private offer, outside shared status fanout.

Local revocation stops affected work, suppresses later input/output and notifies
the requester. It cannot erase bytes already received. Rules persist locally and
cannot be changed by a peer or task. **A grant never enables unsandboxed execution**;
the runtime must independently pass setup and have a dedicated authenticated profile.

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
- Tasks run as an unprivileged user inside separate mount, network and process
  namespaces, without host folders, a normal home, Docker socket or SSH-agent
  mount. Runtime/OS files are read-only. CPU, memory, process count, lifetime and
  source/result sizes are bounded. Output is copied after guest
  processes stop; links and special files are rejected. Received code diffs are
  rebuilt from verified files using Git metadata outside the task tree. Project
  and global Git hooks/filters are not executed during collection.
- System instructions and permission dialogs add restrictions to the VM and
  namespace boundaries. Task/handoff text cannot change local policy. The CLI
  receives only a static credential placeholder; native host injection adds the
  real token after the request leaves the VM. A fixed filtering transport allows
  only stateless Codex inference/model-list requests and rejects hosted tools,
  stored-session references and arbitrary tunnels. Docker, Kitchen's trusted
  controller and the provider remain trusted. Revocation cannot erase data
  already received; unknown isolation vulnerabilities remain possible.
- Governance is deliberately simple: one durable ballot per epoch. Split votes
  or an absent majority can stall membership changes; conflicting valid
  certificates freeze governance. There is no automatic quorum reduction or
  claim of Byzantine consensus. Don't experiment with membership on a critical team.

See [harness setup and truthful allowance support](docs/harnesses.md). Container
account allowance stays **unknown**; host-account quotas are not reused.
Peer-disclosed allowance is self-reported, not an attestation.

## Operational logs

Private JSONL logs live in `logs/` inside your state directory. `/logs` shows
the location and limits. Defaults are **7 days**, a new file each UTC day or
after **1 MiB / 10,000 lines**, whichever comes first. A maximum of **14 files
and 10 MiB total** keeps busy sessions bounded too. Oldest managed files are
removed on startup, before writes and every minute while idle. Restarting opens
a new file, so a crash-partial final line is never appended to.

Logs record lifecycle, connections/membership, local command outcomes, task
state/delivery/recovery, transfer sizes and permission decisions. They omit
prompts, source, agent responses/reasoning, names/titles, command arguments,
paths, credentials and raw error messages. Files are `0600` in a `0700` directory
on POSIX systems. A write failure produces a fixed warning; a burst beyond the
bounded queue produces an aggregate dropped-event count. Normal shutdown flushes
accepted events; a crash or disk failure can lose records. Logs are diagnostics,
not a tamper-proof audit trail.

These limits apply to managed `events-*.jsonl` files only. Task/result artifacts
and unrelated files have separate lifecycles. Docker transcript logging is disabled.
Native scratch logs disappear with the bounded ephemeral home; only dedicated
profile credentials persist. See [logging API options](docs/api.md#operational-logging).

## Development and tests

```sh
npm run check
npm test
npm run test:network
npm run test:runtime                # opt-in; see runtime docs
npm run dev -- demo                 # labeled UI test fixture; no network/model
npm run test:live -- --allow-live codex
npm run test:live:recipe -- --allow-live  # historical runner; remains gated
```

CI runs deterministic mocks and a loopback Holepunch testnet. It never calls a
model. Real runtime probes use synthetic inputs. Provider checks are separately
opt-in and require the dedicated container profile. Missing runtime/sign-in and
refusal are failures. No keys or login tokens are
copied to another cook. See the [TypeScript API](docs/api.md).

`npm run demo:frames` renders labeled UI fixtures for development. They are
separate from the historical live showcase. `npm run demo:live -- --allow-live`
remains blocked until that recorder is updated for the isolated runtime. The
earlier capture used three local cooks, two real Codex tasks and synthetic source.
It recorded invitation/admission, configuration and results in private
`.local/showcase-…` storage. Invite secrets stay masked.

MIT licensed.

<img src="docs/chef.svg" width="102" alt="The Coding Kitchen pixel chef" />
