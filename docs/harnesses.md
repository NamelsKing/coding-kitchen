# Harnesses and allowances

Each cook uses its own local executable and sign-in. Coding Kitchen sends tasks,
not login credentials. An accepting cook runs the task through ACP v1 in a new
workspace/session. Install and sign in to the chosen CLI yourself first.

- **Codex:** `codex` on PATH, through the bundled `@agentclientprotocol/codex-acp`
  bridge. Starts in `workspace-write` mode. Idle quota comes from the documented
  local app-server `account/rateLimits/read` request. Primary/secondary windows,
  reset times and named limit buckets are supported. Reported account credit
  balance is available through `/usage`; credits are never invented as a
  percentage or shared with peers. No model turn is needed for this read.
- **Claude Code:** `claude` on PATH, through the bundled
  `@agentclientprotocol/claude-agent-acp` bridge. Weekly allowance is **unknown**;
  no reliable idle allowance reader is implemented. A sign-in error stays an
  error, rather than a successful empty answer.
- **Cursor:** `agent acp` (or `cursor-agent acp`) on PATH. Allowance is **unknown**.
- **Pi:** install Pi and its [pi-acp bridge](https://github.com/svkozak/pi-acp),
  then put `pi-acp` on PATH. Allowance is **unknown**. Pi's workspace is not an OS
  sandbox: accept tasks only from teammates you trust.

The shared adapter handles answer streaming, local one-time tool decisions,
finite timeouts and cancellation. Reasoning chunks and auth/config messages are
not forwarded to the requester. This application does not grant client
filesystem/terminal ACP capabilities, enable dangerous CLI flags, or install
durable tool approvals. The CLI's own execution and sandbox behavior still
applies. A task workspace is a separate directory, not a security sandbox.

Acceptance is manual by default. `/auto on` permits automatic task acceptance;
tool decisions still require the cook's local approval. Headless mode denies
permission requests. With the TUI open, `/allow` chooses **allow once**, `/deny`
rejects, and an unanswered prompt times out after 60 seconds.

Allowance disclosure defaults off. When enabled, peers receive only a remaining
percentage, source and timestamp. Scheduling prefers the greatest disclosed
remaining allowance, randomizes ties, and falls back to available cooks whose
allowance is unknown. Unknown/hidden is never treated as zero. A percentage
snapshot is not a promise that a provider will accept the next task.

Presence refreshes every 30 seconds and expires after 90 seconds. Allowance reads
refresh every three minutes. A task defaults to 15 minutes and cannot exceed one
hour. There is no background polling when the kitchen is closed.

## Testing boundaries

`npm test` mocks ACP sessions, including permission denial, refusal, timeout and
stream filtering. Network tests use a local Holepunch DHT testnet and mocked
harnesses. Live tests are separate, opt-in and consume the selected CLI account's
normal allowance. No CI job logs in or calls a model.

`npm run test:live -- --allow-live codex` performs a bounded text-only check.
Supported choices are `codex`, `claude`, `cursor` and `pi`; a missing executable
or sign-in is a failure, not a skipped success. Installation of a CLI/bridge does
not establish that its account is signed in.

References: [ACP](https://agentclientprotocol.com/),
[Codex app-server](https://developers.openai.com/codex/app-server),
[Claude headless](https://code.claude.com/docs/en/headless),
[Cursor ACP](https://cursor.com/docs/cli/acp).
