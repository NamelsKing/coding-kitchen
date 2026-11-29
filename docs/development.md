# Contributing

Use Node.js 22.20 or later. Install dependencies with `npm ci`.

```sh
npm run check
npm test
npm run test:network
npm run build
npm pack --dry-run
```

Unit tests use deterministic agent fixtures; peer tests use a local Holepunch
testnet. Neither calls a model. `npm run test:ui:frames` renders labeled dashboard
fixtures into `.local/fixture-frames` for visual review.

Runtime tests are opt-in and require a local container engine; see
[runtime verification](harnesses.md#verification). `npm run test:live -- --allow-live codex`
runs a bounded transport check using an already configured runtime and the
cook's subscription allowance. It does not import host CLI credentials.

## Coding-agent adapters

Implement `Harness.run()` for streamed output and local permission decisions,
and `allowance()` for usage information. Unknown allowance is valid.

Command definitions live in `src/agent-adapters.ts`; runtime selection lives in
`src/session.ts`. ACP integrations use `AcpHarness` with a trusted
`SandboxLauncher`. The launcher must keep credentials outside task tools, start
fresh task context and stop every task process before collecting results.

Include adapter contract fixtures, setup instructions and boundary tests in a
pull request. See the [TypeScript API](api.md) and [roadmap](../ROADMAP.md).
