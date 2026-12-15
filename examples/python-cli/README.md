# Python CLI Example

Zero-dependency Python client for `taco-sidecar` over NDJSON JSON-RPC 2.0 stdio.
The script demonstrates the wire protocol without any npm / Node
dependency on the client side — only the sidecar itself.

## Prerequisites

- Python 3.9+
- `taco-sidecar` reachable as one of:
  - on `PATH` (e.g. `npm i -g @taco-ai/sidecar@^0.4.9`),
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

## Install

Nothing to install — the script uses only the Python standard library.
Clone (or copy) `taco_client.py` and run it directly.

## Usage

```bash
python3 taco_client.py [cwd]
```

`cwd` defaults to the current directory.

## What it does

1. Spawns `taco-sidecar`.
2. Sends the mandatory `initialize` handshake (protocol 3.0) and
   reads `serverVersion` / `protocolVersion` / `pid` / `instanceId`
   from the response.
3. Calls `workspace.list` (omitting `params`, as required by 3.0 no-params RPCs).
4. Calls `session.create` with `initialPrompt` so the session is
   attached and the first turn runs in the same RPC.
5. Sends `session.prompt` and demonstrates push-frame interleaving:
   any `session.event` push frames that arrive while the RPC is in
   flight are printed and the function keeps reading until the
   `id`-matched response lands.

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
