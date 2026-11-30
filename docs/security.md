# Security and operational logs

## Privacy and trust

- Automatic project context requires separate consent to share a cook’s committed
  source, bound to that exact local registration and existing requester grants.
  The selector gets eligible IDs/descriptions only; trusted host code validates
  its choice before exporting a bounded immutable snapshot. Model output cannot
  choose host paths, remotes or policy.
- The selected source hash/project/base is bound to the private result delivery.
  A chief checkout is bound only after independent source/registration matching;
  otherwise verified files form a private synthetic baseline, with no peer Git
  objects imported. A source owned only by the cook cannot be automatically
  forwarded to another cook on retries or follow-ups.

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
- Chief recipe worktrees use private Git metadata and fixed hooks/filter policy.
  A verified result is applied only at its expected clean base; ambiguous crash
  recovery or local edits block the result rather than overwrite them. Checkpoint
  commits stay on the recipe branch. Imported peer patch text is never executed.
- Local identity and task history are private files outside the source checkout,
  under `$XDG_DATA_HOME/coding-kitchen` or `~/.local/share/coding-kitchen`.
  `--state PATH` / `CODING_KITCHEN_HOME` override this location. One process and
  one active kitchen per state directory. Keep that directory private. Leaving archives
  kitchen records while retaining signed governance checkpoints, local runtime sign-in
  and cook time limits. Joining a different kitchen starts with incoming grants closed.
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
- Peer connections bound outgoing queues to 256 messages / 2 MiB and incoming
  pending work to 1,024 messages / 2 MiB. Slow application handlers pause socket
  reads; overload or a stalled write closes that connection. Membership and
  artifact transfers use 16 KiB logical chunks (the final chunk may be shorter),
  so byte limits also bound buffered chunk counts. TCP fragmentation is handled
  separately by the frame decoder. These limits reduce resource exhaustion;
  they do not make an approved peer trustworthy.
- Private transfers expire after **30 seconds without a valid chunk** or
  **5 minutes overall**. At most four are received concurrently. Accepted task
  input has an **11-minute setup window**, checked by the health loop; malformed
  setup cannot commit a prompt or retain a permanently occupied cook slot.
  Repeated checkpoints reuse a verified per-attempt file instead of retaining
  another archive. An explicitly selected cook stays reserved while offline.
  Live text is a bounded best-effort preview; the complete confirmed response is
  transferred separately. Incoming checkpoint candidates are not reused until
  their final receipt and file provenance have been verified.
  Incoming history is capped per requester and leaves capacity for local work;
  cancelled offers that were never accepted do not consume durable recipe slots.
  Discovery retains bounded, expiring queues per sender and purges revoked peers.

See [harness setup and truthful allowance support](harnesses.md). Container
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
Task scratch logs disappear with the ephemeral home; provider credentials
remain in the native host credential store. See [logging API options](api.md#operational-logging).
