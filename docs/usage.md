# Using the kitchen

## Cook together

**Outgoing** shows work you requested and its accepting cook. **Incoming** shows
offers, tasks you are executing, and available work from other cooks. The right
panel lists cooks and people waiting for admission.

Use **Tab / ← →** to choose a panel and **↑ ↓** to select a row. Press **n** to
open the single-field request form, **t** for quick text, **/** for an advanced command, and **Esc** to return to navigation. Ordinary
letters never invoke shortcuts while you are typing.

Paste with your terminal’s normal shortcut (**Cmd+V** on macOS, typically
**Ctrl+Shift+V** on Linux), or **Ctrl+V** to read the local clipboard directly.
Pasting opens the composer, preserves multiline text and inserts at the cursor;
**Enter** submits only after you review it. Input is limited to 128 KiB encoded.
Use terminal selection and its Copy command (**Cmd+C** on macOS) to copy text.
**Ctrl+C exits from the dashboard**. In a guided form it copies the focused non-secret field; **Esc** returns to the dashboard. Terminal Copy remains available for selected text.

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

On an incoming offer, **Enter** opens **Recipe Actions**. Choose **Accept & cook**
or **Decline**. The acceptance is tied to the offer you reviewed: changed offers
require another review. Without a ready backend, acceptance opens setup instead.
Select a cook and press **Enter** to start a request addressed to that identity.

**m** opens the main menu; **p** Projects; **b** Backend; **s** Settings;
**i** Invite & kitchen; **n** New recipe. New recipe sends one prompt with automatic cook/context choice. **Menu → Recipe options** retains explicit type, chief-project and recipient selection. Choices support mouse clicks in compatible
terminals, or arrows and Enter. Forms accept bounded pasted text and paths.

Settings controls the coding CLI, pickup, allowance disclosure, daily cook hours
and requester recovery. Manual acceptance is the default. Projects holds local
source registration and incoming permissions. A cook can allow an incoming project
ID without cloning another checkout. Explicit member restrictions override shared
kitchen permissions; manage them under **Cooks & membership → name → Incoming access**.

The invite menu copies or temporarily reveals the private invite. The creator
admits initial applicants by name/fingerprint. After **Lock kitchen**, membership
changes require a strict majority of **all** approved keys, including offline
members. Public keys synchronize over authenticated peer connections; no manual
key entry is needed. Ballots and certified history survive leaving and rejoining
the same kitchen. Local recipe trees retain their stable paths; archived records
are kept under the private state directory's `kitchen-history` folder.

## Advanced commands

The cook’s agent routes automatic requests only across registered projects whose
exact registration has local-source consent and whose requester grant permits
that project. No project is opened based on a model-supplied path. A selected
committed snapshot is verified before creating the chief’s recipe tree. Code
follow-ups continue that checkpoint. Private cook-only source cannot be silently
forwarded to another cook during reassignment; independently matching chief source
uses the ordinary handoff flow. Removing a source registration revokes its sharing
consent. Wire version **5** carries private selection/source provenance; older
peers must update.

The guided app covers the ordinary workflow. These commands remain available for
explicit local operations and existing integrations:

```text
/use parser
/to COOK_PREFIX
/title Fix empty input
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
- **Review changes:** `/show RECIPE` selects the response; **v** switches to the
  verified result. Code results are applied and checkpointed in a dedicated chief
  Git worktree. The Result tab shows its path and HEAD. Your original checkout
  and branch stay unchanged. No tests, push or PR runs automatically.
- **Continue the recipe:** **f** or `/followup RECIPE TEXT` sends another stage,
  using the previous checkpoint as its source and preferring the same cook. Each
  stage starts a fresh CLI session with bounded prior context. An offline cook
  stays assigned until it returns or you use `/offer RECIPE OTHER_COOK`.
- **Inspect history:** `/stage RECIPE NUMBER` shows that stage's full response and
  result. `/show RECIPE` returns to the current stage. Recipes support 64 stages.
- **Finish:** **x** or `/close RECIPE` closes an inactive recipe. A completed stage
  alone leaves it open. Worktrees and stage history are retained after closing.
- **Resolve conflicts:** if the worktree is dirty or its HEAD changed, the result
  is retained for review. Preserve your edits and restore the expected clean base,
  then `/apply RECIPE yes` retries. Never reset local work just to make a result fit.
  Private per-attempt backups retain the source snapshot.
- **Open a PR explicitly:** `/pr RECIPE yes` applies the combined verified stages
  to your original checkout only if it is clean at the initial base, then creates
  a `kitchen/…` branch, commits, pushes and opens a PR using your host Git/`gh`
  login. This is a separate local action; a cook cannot invoke it. Older recipes
  retain manual `/apply` and `/pr` behavior.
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
Kitchen wire protocol is **v5**; upgrade all peers together. Existing saved settings
and code artifacts remain readable.

## Cook project policy

Incoming work is **denied by default**, including after upgrading older settings.
Kitchen admission permits communication; each cook separately approves work.
Code grants match both the authenticated requester's key and an opaque project
ID. IDs are labels, never paths on the cook's machine. Explicit code requests
provide an untrusted requester snapshot. Automatic context can instead use the
cook's separately consented committed source. Both run in a fresh task workspace.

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

## Choose the chief's project folder

Use `coding-kitchen project add app /path/to/existing/repo`, or clone once with
`coding-kitchen project clone app https://github.com/team/repo.git /path/to/new/folder`.
The clone destination must not exist; `--branch NAME` pins a specific branch.
Then `/use app` selects it. Host Git fetches only the pinned source; each recipe
gets its own private worktree at that commit. Follow-ups use the recipe checkpoint
instead of pulling unrelated new upstream work. Cook folders and credentials are
never selected by the chief's prompt.

### Granting access when local-source sharing is enabled

`/project allow KEY ID` grants processing of requester snapshots when local-source
sharing is off. If cook-source consent is configured, it refuses unless you use
`/project allow KEY ID source`, explicitly acknowledging that this requester may
also receive committed local source. The guarded app permission screens show the
same disclosure and audience. `/project deny KEY ID` always revokes access without
an acknowledgment. Local-source consent alone never broadens requester grants.
`/auto-route` returns the quick composer to automatic context; `/question`,
`/files` and `/use ID` choose explicit modes.
