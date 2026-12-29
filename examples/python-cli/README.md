# Python CLI Example

Zero-dependency Python client for `taco-sidecar` over NDJSON JSON-RPC 2.0 stdio.
The script demonstrates the wire protocol without any npm / Node
dependency on the client side — only the sidecar itself.

## Prerequisites

- Python 3.9+
- `taco-sidecar` reachable as one of:
  - on `PATH` (e.g. `npm i -g @taco-ai/sidecar@^0.5.6`),
  - the bundled binary from a release tarball at
    `<install-prefix>/lib/node_modules/@taco-ai/sidecar/dist/runtime/<platform>/bin/taco-sidecar-node`,
  - a monorepo checkout running `pnpm dev` in `packages/sidecar`
    (TypeScript source via `tsx`),
  - **or** set `TACO_SIDECAR_CMD` (and optionally `TACO_SIDECAR_ARGS`) to
    point at any of the above. For a monorepo checkout:

    ```bash
    export TACO_SIDECAR_CMD=tsx
    export TACO_SIDECAR_ARGS='packages/sidecar/src/index.ts'
    ```

    Relative `TACO_SIDECAR_ARGS` paths resolve from the directory where you
    launch `taco_client.py` (the sidecar inherits it); the optional `[cwd]`
    argument is passed only as the workspace to open, not as the child cwd.

## Install

Nothing to install — the script uses only the Python standard library.
Clone (or copy) `taco_client.py` and run it directly.

## Usage

```bash
python3 taco_client.py [cwd]
```

`cwd` defaults to the current directory. The script exits non-zero on any
RPC failure.

> **Model credentials & `TACO_HOME` isolation.** Steps 4–5 run two real LLM
> turns (`initialPrompt` then `session.prompt`), so a working model is
> required. Unless `TACO_HOME` is already set in your environment, the script
> runs the sidecar against a throwaway temporary `TACO_HOME` (removed on exit)
> so it never reads or writes your real sessions or connects your configured
> IM channels. Provide credentials via environment variables (e.g.
> `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`); if you explicitly set `TACO_HOME`
> to reuse an existing configured home, be aware that sidecar will also start
> its configured IM channels.

## What it does

1. Spawns `taco-sidecar`.
2. Sends the mandatory `initialize` handshake (protocol 3.0) and
   reads `serverVersion` / `protocolVersion` / `pid` / `instanceId`
   from the response.
3. Calls `workspace.list` (omitting `params`, as required by 3.0 no-params RPCs).
4. Calls `session.create` with `initialPrompt` so the session is
   attached and the first turn runs in the same RPC.
5. Sends `session.prompt` and demonstrates push-frame interleaving:
   `session.event` subtypes and other push notifications that arrive while
   the RPC is in flight are printed, and the function keeps reading until
   the `id`-matched response lands. If the model call itself fails (e.g. bad
   or missing credentials), `session.create` / `session.prompt` returns an
   RPC `error` and the script exits non-zero with sidecar stderr diagnostics.

> **Why `initialize` matters.** Every RPC except `initialize` returns
> `not_initialized` until the handshake completes. The `initialize`
> response carries `serverVersion`, `protocolVersion`, `pid`, and
> `instanceId` as the readiness signal.
>
> **Which version to declare.** The script sends `protocolVersion
> {major: 3, minor: 0}` — the floor every 3.x server accepts. The server
> rejects a client whose major differs or whose minor is *newer* than
> its own, so declaring the lowest 3.x minor keeps the script working
> against every 3.x sidecar. A server answers with its own version,
> which is the authoritative one.

## Minimal stdio round-trip

For environments where installing the full client is overkill, the
shared smoke script in `examples/snippets/stdio_smoke.py` covers
`initialize → workspace.list → workspace.ensure → session.list`
without touching LLM state.
