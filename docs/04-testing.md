# Testing & Debugging Guide

> How to run end-to-end verification and capture runtime evidence.

## Release regression checks

From the repository root, run `pnpm ci:local`, which runs:

```text
pnpm protocol:build && pnpm shared:build && pnpm acp:build && pnpm extension-api:build && pnpm lint && pnpm lint:comments && pnpm lint:i18n && pnpm knip && pnpm typecheck && pnpm deps:circular && pnpm test && pnpm test:integration && pnpm --filter @taco-ai/desktop build && pnpm pack:smoke
```

These checks require no paid model call; SDK tests use isolated fake
providers and transports.

When the default parallel package run saturates filesystem event delivery, use
the same complete package suite with bounded concurrency, then run the client
and component suites normally:

```bash
node --experimental-transform-types \
  --import ./packages/sidecar/tests/_helpers/tsResolveHooks.ts \
  --import ./packages/sidecar/tests/_helpers/testSetup.ts \
  --test-concurrency=4 --test-force-exit --test 'packages/**/tests/**/*.test.ts'
pnpm test:client
pnpm test:components
```

Check multi-workspace navigation and restored groups, scoped Agent CRUD and
Codex tool restrictions, authorized memory reads after association revocation,
IM handoff replay, recovered cancellation, self-fired jobs, and child message
settlement. Regressions live beside their module tests; no manual API login is
needed. A real runtime smoke test is separate: native credentials and an
installed Claude/Codex SDK are required, and model turns may incur charges.

## ACP end-to-end flows

The ACP bridge has two directions, and each has an end-to-end flow under
`packages/acp/tests/e2e/`. Both drive real processes — a real daemon, a real
`taco acp` bridge, and a real external ACP agent — so they need a model
endpoint:

```bash
TACO_E2E_MODEL_BASE_URL=http://127.0.0.1:15721 pnpm --filter @taco-ai/acp e2e
```

`TACO_E2E_MODEL_BASE_URL` points at an Anthropic-compatible endpoint; the
endpoint's key comes from `TACO_E2E_MODEL_API_KEY` and the model id from
`TACO_E2E_MODEL_ID` (default `claude-sonnet-4-5`). Without the base URL both
flows exit 0 having done nothing.

- `acpServerFlow.mjs` — ACP as the server: a `taco acp` bridge serves an ACP
  client over stdio, covering the handshake, a streaming prompt, history
  replay, an approval request and a cancelled turn.
- `acpSubagentFlow.mjs` — ACP as the subagent: a session's model calls the
  `agent` tool, the acp engine spawns the external ACP agent process, and the
  answer reaches the parent session and the child's transcript.

## 1. End-to-end testing

### Tier 1 — protocol smoke (no API key needed)

Start sidecar, send initialize + workspace.ensure:

```bash
cd packages/sidecar
pnpm dev    # starts sidecar with stdio transport
```

In a second terminal, drive the protocol manually. The runnable
versions of this are `examples/snippets/stdio_smoke.py` (hand-rolled
NDJSON) and `examples/snippets/typed_smoke.ts` (typed client) — both
drive the same frame sequence. Expect:

- `initialize` response with `serverCapabilities` (and identity:
  `serverVersion` / `pid` / `instanceId`)
- `workspace.ensure` returns `{"jsonrpc":"2.0","id":"2","result":{"cwd"}}`

> Protocol 3.0 uses JSON-RPC 2.0 envelopes (`"jsonrpc":"2.0"` + `"result"` /
> `"error"`). Readiness and identity travel on the `initialize` response.

### Tier 2 — Node client smoke (no API key)

The `examples/node-tui` driver attaches a session with an `initialPrompt`,
then expects the LLM to respond. That requires an API key for any
non-trivial run, so this tier is the same as Tier 3 (just verify it
boots without crash; if the model surfaces an auth error, that is the
expected behavior — the protocol stack is the success criterion here).

### Tier 3 — Node client E2E (API key needed)

```bash
export ANTHROPIC_API_KEY=sk-ant-...
cd examples/node-tui
pnpm start /tmp/test
```

Type a line at the `taco>` prompt. Expect: `initialize` handshake on
connect (the v1 hello frame is gone), `[event] ...` lines for each
`session.event` push (the terminal truncates the payload to 120 chars —
it does not render token-level streaming deltas), then `[response] ...`
once the turn completes.

### Tier 4 — desktop

```bash
cd clients/taco-desktop
pnpm install
pnpm tauri:dev
```

Tauri WebView opens with the sidebar (workspaces + sessions) and the
chat pane. During app setup the Rust backend prewarms the shared daemon
(`prewarm_daemon` in `sidecar_lifecycle.rs`, which calls `workspace_ensure`)
and, in release builds only, best-effort registers the background service via
`taco install`. The frontend also calls `workspace_ensure`; when there is no
active connection, debug builds spawn the `@taco-ai/cli` launcher (`taco start`)
and release builds spawn the bundled sidecar bundle directly, after which Rust
waits for and connects to the daemon's NDJSON socket.
Icons ship in `src-tauri/icons/`; run `cd src-tauri && cargo check` for a
quick Rust compile check.

## 2. Debugging tips

### Raw NDJSON capture

```bash
cd packages/sidecar
{ echo '{"jsonrpc":"2.0","id":"1","method":"initialize","params":{"protocolVersion":{"major":3,"minor":0},"clientCapabilities":{}}}' ; sleep 5 ; } \
  | pnpm exec tsx src/index.ts 2>&1 | tee /tmp/taco-log.txt
```

### Inspect a session's JSONL

Session files live under a per-`cwd` slug directory in `sessionsRoot`: a leading
`/` or `\` is stripped and remaining `/`, `\`, and `:` are replaced by `-`, then
wrapped in `--...--` (so `/tmp/x` → `--tmp-x--`). Each file is named
`<timestamp>_<encoded sessionId>.jsonl` (with `:` and `.` in the ISO timestamp
replaced by `-`). Task lists are stored separately at
`sessionsRoot/<sessionId>/tasks`, not inside the slug directory.

```bash
ls -la ~/.taco/sessions/--tmp-x--/*.jsonl
head -3 ~/.taco/sessions/--tmp-x--/*.jsonl
```

### Reset sessions

```bash
rm -rf ~/.taco/sessions
```

The sidecar will not auto-cleanup; this is a manual reset.

### Reset config

```bash
rm ~/.taco/taco.json
```

The next sidecar start will rebuild with defaults (`enabled: true`,
`threshold: 0.7`).