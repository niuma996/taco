# Contributing to Taco

Thanks for taking the time to improve Taco. This document covers what
you need to make a clean PR. The detailed conventions in
[`CLAUDE.md`](CLAUDE.md) are load-bearing — read them first.

## Project conventions (read first)

- **Language.** Use **English** for all source code, comments, commit
  messages, identifiers, and issue/PR text. Use **Chinese** in
  user-facing product strings (the desktop UI is bilingual; ship
  en + zh together unless your change is purely internal).
- **Module system.** The whole repo is ESM. Use `node:` builtins, no
  `require()`, no default exports. See `CLAUDE.md §Module System`.
- **File naming.** `camelCase.ts` for sources, `PascalCase.tsx` for
  React components, `kebab-case/` for directories.
- **Imports.** `.ts` in `packages/sidecar/src`, `.js` in
  `packages/{shared,protocol}`, no extension in `clients/*/src`. Never
  `require()`.

## Dev setup

Prerequisites: Node `>=22` (`.node-version`), `pnpm@11.5.0`
(`packageManager` in `package.json`).

```bash
git clone <repo> taco
cd taco
pnpm install
```

`pnpm install` resolves all five workspace packages
(`@taco-ai/{protocol,shared,sidecar,debug-console,desktop}`) and the
Pi runtime.

### First-time checks

```bash
pnpm typecheck      # tsc -p tsconfig.json --noEmit, whole repo
pnpm lint           # biome check .
pnpm lint:comments  # scripts/check-comments.mjs (staleness)
pnpm test           # node --test across packages + clients
```

All four must pass before opening a PR.

## Daily workflow

### Branching

```bash
git checkout -b codex/<short-topic>
```

Examples: `codex/fix-session-attached-race`,
`codex/docs-mcp-reload`.

Commit messages follow Conventional Commits (the project uses scopes
to mirror directory layout):

```
feat(sidecar): add session.taskHistory.get handler
fix(desktop): debounce chat input during compacting
docs(protocol): regenerate sidecar-protocol.md
chore(sidecar): drop legacy IM_DISABLED_FS_TOOLS export
refactor(shared): split TacoClientBase dispatch wiring
test(sidecar): cover commandId dedupe under concurrent prompts
```

### Before opening a PR

Run in order:

1. `pnpm typecheck` — must be clean.
2. `pnpm lint` — biome must be clean (auto-format with
   `pnpm exec biome check --write .` if needed).
3. `pnpm test` — all tests pass. If you changed protocol types or RPC
   method names, also run `pnpm sidecar:docs` and commit the
   regenerated `docs/sidecar-protocol.md`.
4. `pnpm pack:smoke` — only when your change touches
   `packages/{protocol,shared,sidecar}` `package.json` / build config.
   This is what CI runs on the release path.
5. **Manual verification** — anything user-visible should be checked
   end-to-end. For the desktop, `pnpm tauri:dev` runs against the
   sidecar source (debug builds), so edits take effect without
   re-staging.

### Verify the desktop development window

- From the checkout you are testing, run `pnpm dev:desktop`. The native
  window is titled **Taco · Dev**, and the top bar shows a **Dev** badge
  only when the Vite frontend has actually loaded.
- Check the `taco-dev:` line in the same terminal. Its PID must still be
  running, its executable must be under this checkout's `src-tauri/target/`,
  and its dev URL must be `http://localhost:1420/`. To check a port conflict
  on macOS, use `lsof -nP -iTCP:1420 -sTCP:LISTEN`, then
  `lsof -a -p <vite-pid> -d cwd` to verify the Vite checkout.
- Before using a captured window as evidence, check both the **Dev** badge
  and the WebView URL (`http://localhost:1420/`, not `tauri://localhost`).
  Do not select a window by `Taco` alone: app lookup can launch an old bundle.
  If the dev launcher exits instead of printing a new PID, check for a
  previously launched dev bundle. Quit only the conflicting instance and
  rerun the command; do not kill all Taco processes by name.

### PR description

Use this template:

```markdown
## What
One paragraph: what changed and why.

## How
Bullets or short prose: the design choices that aren't obvious from
the diff.

## Verification
- [ ] pnpm typecheck
- [ ] pnpm lint
- [ ] pnpm test
- [ ] manual repro of the original issue
- [ ] (if RPC/protocol) pnpm sidecar:docs regenerated
- [ ] (if release-affecting) pnpm pack:smoke

## Risk
Anything that could regress: sidecar lifecycle, push-stream dedup,
permission broker decisions, MCP server lifecycle, IM channel state
machine.
```

A reviewer should be able to read "What + Risk" and know whether to
approve without opening the diff.

## Release

Tag-driven (`desktop-v*`, `sidecar-v*`); CI publishes on tag push. The
pipeline has three sequenced gates — any failure cascades downstream,
so the local preflight below must pass before pushing tags.

### Pre-flight (local)

```bash
# 1. Bump the version in the release manifests:
#      packages/{shared,protocol,extension-api,cli,sidecar}/package.json
#      clients/taco-desktop/src-tauri/tauri.conf.json
#    The root package.json and clients/{taco-desktop,debug-console} are
#    "private": true and deliberately stay off the release line.
#    Author release-notes/vX.Y.Z.md in the same commit.
#    Do NOT touch the version in packages/builtin-extensions/src/* —
#    each built-in extension versions itself, independently of the sidecar.
pnpm install --no-frozen-lockfile
pnpm install --frozen-lockfile   # must succeed - proves CI will install

# 2. Run every CI gate locally. This is what release-sidecar.yml gates
#    publish on, plus what ci.yml gates main on.
pnpm ci:local

# 3. Run the full release preflight (lockfile sync + storage probe)
pnpm release:preflight
```

If `release:preflight` fails on `lockfile-sync`, you bumped a
`package.json` without re-running `pnpm install`. Run
`pnpm install --no-frozen-lockfile`, verify with `pnpm install
--frozen-lockfile`, and commit the lockfile.

If `release:preflight` fails on `artifact-storage`, clean old
artifacts at Settings -> Actions -> General -> Artifact and log
retention before pushing tags.

### Tag + push

```bash
# Dry-run first to confirm target commit + tag state
node scripts/release-tag.mjs 0.1.1

# Force-move desktop-v0.1.1 and sidecar-v0.1.1 to HEAD and push
node scripts/release-tag.mjs 0.1.1 --push
```

`release-tag.mjs` refuses to run with a dirty working tree unless
`--allow-dirty` is passed. It force-moves the local tag to HEAD,
deletes the remote tag, then pushes the new tag - the standard dance
because Git tags are not moved by `git push --force`.

### After pushing

Watch the `release-sidecar / type + lint` job first - if it fails the
rest cascade as `skipped` because matrix builds depend on it. Then
`release-sidecar / build-libs` and the matrix builds (`build`,
`build-mac`). If `actions/upload-artifact@v4` fails with "Artifact
storage quota has been hit", the run is dead - quota only refreshes
every 6-12 hours.

### Reviewing

Two approvals are required for changes touching:

- `packages/sidecar/src/server/**` (handler dispatch, push wiring,
  commandId dedup)
- `packages/protocol/src/**` (wire contract — any change here breaks
  every downstream client)
- `packages/shared/**` (`TacoClientBase` and the typed RPC surface
  are consumed by every client)
- `clients/taco-desktop/src-tauri/**` (Rust process management)
- `clients/taco-desktop/src/lib/clients/tacoClient.ts` (Tauri transport
  state machine)

Other changes need one approval. Use the GitHub suggestion block for
small fixes; re-request review after addressing comments.

## Adding a new RPC

1. Declare the request shape in `packages/protocol/src/schemas/<domain>.ts`.
   Use the branded id schemas from `schemas/fields.ts` for workspace,
   session and tool-call ids. Derive any exported params type with
   `ParamsOf<typeof fooSchema>`; declare the result type in the domain's
   DTO or contract module. Do not add a second request interface.
2. Add one row in `packages/protocol/src/rpcContract/<domain>.ts`:
   `foo: row<FooResult>()("foo.bar", "workspace", fooSchema)`.
   The row generates the method constant, scope and schema tables.
   `packages/shared/rpcMethods.ts` only re-exports names and owns timeout policy.
3. Register the handler in `packages/sidecar/src/server/handlers/<domain>.ts`
   with `registerMethod("foo", ensureWorkspace, handler, options)`.
   The key is the contract key. Set `command: true` for retry-deduplicated
   mutations and `turnStart: true` for exclusive model-turn entry points.
   Client routing scope and server `ensureWorkspace` are separate decisions.
   Keep authorization, state and cross-field checks in the handler.
4. Add the client facade in `packages/shared/typedRpc.ts`, sending through
   `createContractDispatch`. The dedicated jobs facade uses
   `createProcessContractDispatch`; model/internal callers use the typed
   self-RPC dispatcher or `createRpcRequest`. Update the relevant facade's
   coverage expectation when a new method intentionally belongs elsewhere.
5. Add an invalid-input regression case and a valid JSON-serialized payload
   case through the registered schema. Contract assertions check method/scope
   coverage and reject untyped params; runtime tests cover constraints such
   as `minLength`, patterns and handler semantics.
6. Run `pnpm protocol:build`, `pnpm shared:build`, and `pnpm extension-api:build` before consumer tests,
   then lint, typecheck, dependency checks and the relevant tests. Run
   `pnpm sidecar:docs` and commit the regenerated method inventory.

The data RPC contract does not include Tauri commands/events or the daemon's
control socket. Desktop-only fields belong in desktop state or desktop
configuration; do not add them to a sidecar request just to reuse its envelope.

## Adding a new IM channel

1. Add a manifest to `packages/sidecar/src/channels/builtinManifests.ts`.
2. Add a `case` in
   `packages/sidecar/src/channels/channelFactory.ts` that
   dynamic-imports your SDK module. If the SDK is optional, throw an
   `SdkMissingError`-style typed error so the desktop can surface a
   "install SDK" affordance.
3. Implement `Channel` + `ChannelHandle` from
   `packages/sidecar/src/channels/types.ts`.
4. If the channel needs an interactive bind flow (QR / pairing code),
   use `ChannelBindBroker.requestScan` / `requestVerifyCode` — do NOT
   invent a new reverse-request channel; the protocol is
   one-directional.

## Adding a new built-in extension

1. Add the implementation and any `skills/` under `packages/builtin-extensions/src/<name>/`.
   Export a `BuiltinManifest` or a manifest factory from a package subpath.
2. Add it to `packages/sidecar/src/extensions/builtinManifests.ts`. If it needs
   a Sidecar service, pass the service through a narrow interface from the host.
3. If it injects tag content, register the tag spec via
   `registry.addExtensionTag(name, tagName, spec)` — tags declared
   outside this path will not survive `tuiVisibility` filtering.

For security issues, do NOT open a public issue — follow
[`SECURITY.md`](SECURITY.md).