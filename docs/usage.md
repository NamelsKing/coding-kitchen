# Using the kitchen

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
Kitchen wire protocol is **v4**; upgrade all peers together. Existing saved settings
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

## Choose the chief's project folder

Use `coding-kitchen project add app /path/to/existing/repo`, or clone once with
`coding-kitchen project clone app https://github.com/team/repo.git /path/to/new/folder`.
The clone destination must not exist; `--branch NAME` pins a specific branch.
Then `/use app` selects it. Host Git fetches only the pinned source; each recipe
gets its own private worktree at that commit. Follow-ups use the recipe checkpoint
instead of pulling unrelated new upstream work. Cook folders and credentials are
never selected by the chief's prompt.
