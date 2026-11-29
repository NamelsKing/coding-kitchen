# Contributing

Use Node.js 22.20 or later. Clone the repository, then install dependencies with `npm ci`.
After `npm run build`, use `npm link --offline --ignore-scripts` for a local CLI.
Keep that checkout in place while using the link.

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

## Releases

Releases are published from GitHub Actions through npm trusted publishing (OIDC).
No npm token or repository secret is required. The publisher is bound to
`NamelsKing/coding-kitchen`, workflow `publish.yml`, environment `npm`.

1. Update `package.json`, `package-lock.json`, the `--version` literal in
   `src/cli.tsx` and the dashboard version in `src/ui.tsx` together.
2. Run the checks above and merge the release commit to `main`.
3. Tag that commit `vX.Y.Z` matching the package version, and push the tag.
4. Check the Publish npm workflow, then verify the npm version and provenance.

Only matching stable version tags publish. An unprivileged job runs type, unit
and peer checks and packs the release. A separate OIDC job publishes that exact
tarball with lifecycle scripts disabled. Do not add `NPM_TOKEN` or
`NODE_AUTH_TOKEN` secrets to this workflow.
