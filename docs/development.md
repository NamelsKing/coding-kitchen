# Development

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
copied to another cook. See the [TypeScript API](api.md).

`npm run demo:frames` renders labeled UI fixtures for development. They are
separate from the historical live showcase. `npm run demo:live -- --allow-live`
is the local showcase recorder. The original capture used three local cooks,
two real Codex tasks and synthetic source.
It recorded invitation/admission, configuration and results in private
`.local/showcase-…` storage. Invite secrets stay masked.

## Add a coding-agent adapter

`Harness` is the integration boundary: implement `run()` for streamed text/tool
events and local permission decisions, plus `allowance()` (unknown is valid).
Use `AcpHarness` for ACP agents and provide a trusted `SandboxLauncher`; a bare
command is not an execution boundary. Keep credentials outside task-visible files,
use fresh task context, and stop all task processes before collecting results.

Built-in command definitions live in `src/agent-adapters.ts`; CLI selection and
runtime binding live in `src/session.ts`. New integrations can arrive as PRs with
contract fixtures and instructions for the contributor’s harness. See the
[adapter API](api.md#agent-adapters) and [runtime setup](harnesses.md).
