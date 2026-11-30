# Taco

[English](README.md) · [中文](README.zh.md)

<p align="center">
  <img src="assets/taco.png" alt="Taco Logo" width="200" />
</p>

A minimal sidecar protocol layer + multi-client debug terminal built on Pi's `AgentHarness`, exposing an NDJSON-over-stdio JSON-RPC surface so any client in any language can drive multi-workspace, multi-session agent conversations.

Taco includes a sidecar server (`@taco-ai/sidecar`), a typed Node client (`@taco-ai/shared`), a wire contract (`@taco-ai/protocol`), types for extension authors (`@taco-ai/extension-api`), and a Tauri 2 + React desktop app.

## Project Highlights

- **Agent conversations.** `agent` creates a child, `chatToAgent` sends context or continues it, and `listAgentSessions` discovers communicable instances across standard, Claude Code, and Codex runtimes. Tool whitelists and depth limits constrain each child.
- **`skill` tool.** Loads by name; inline enqueues `<skill_body name="NAME">` protected by `skillReinjector`, subagent mode spawns a fresh session via `spawnSkillSubagent`.
- **Plan mode.** `planEnter` opens `.taco/plans/<slug>.md`; inspection and plan writes are allowed; other file writes within workspace or associated directories need individual approval, while shell writes stay blocked. `planExit` presents the plan for approval.
- **Prompt tag system.** Each `<tag>` carries a `compression` policy (`pin` / `pinOnce` / `summarize` / `drop`) and `tuiVisibility` (`visible` / `hidden` / `ephemeral`).
- **Extension system.** New capabilities ship as extensions rather than being built into the runtime — process-level and workspace-level contributions merge into one frozen set, and an extension brings its own tags.
- **JSONL storage.** Sessions / history / event logs go through `JsonlSessionStorage` + `JsonlSessionRepo` — append-only, replayable, no schema migrations.
- **Pi as a dependency.** `@taco-ai/pi-harness` `0.2.0` and `pi-ai` `1.5.2`; consumes upstream APIs directly. `pi-harness` is our compatibility package for the `AgentHarness` that Pi 1.0 deleted from `pi-agent-core`.
- **Standalone deploy.** `@taco-ai/sidecar` is a standalone npm package with its own bin. It supports two running modes — direct `NDJSON over stdio` (any language can drive it that way) and the long-lived daemon mode used by `taco start` and the Tauri desktop. Tenant isolation in daemon mode is "another control endpoint", not "another process".
- **One daemon, many workspaces.** The desktop daemon serves every workspace the UI has open, routed by `cwd`. The same NDJSON socket can carry traffic from multiple clients concurrently.

## What's Next

- **Plan / Tasks / Memory keep refining.** Reminder cadence, hook ordering, extraction prompt quality are still evolving.
- **Coding strength lands in extensions.** Patches / refactors / test runners go through the extension system.
- **Harden the safety envelope.** `PermissionBroker` already isolates read-only subagents and supports per-workspace IM policies; sandboxing and finer-grained IM policy are next.

## Repository Layout

```
taco/
├── packages/
│   ├── protocol/              # Wire contract (types + constants)
│   ├── shared/                # Typed Node client + spawn helper
│   ├── extension-api/         # Public extension author types
│   ├── builtin-extensions/    # Built-in plugins shipped with the runtime
│   └── sidecar/               # NDJSON over stdio service process
├── clients/
│   └── taco-desktop/          # Tauri 2 + React desktop client
├── examples/
│   ├── python-cli/            # Python integration sample
│   ├── extension-minimal/      # Minimal extension example
│   └── node-tui/              # Node TUI integration sample
├── docs/                      # Design docs + protocol spec
├── assets/                    # Images
└── scripts/                   # Repo-level scripts
```

## Quick Start

<p align="center">
  <img src="assets/desktop3.png" alt="Taco Desktop" />
</p>

```bash
git clone <repo> taco
cd taco
pnpm install
pnpm protocol:build && pnpm shared:build && pnpm extension-api:build
```

### Run the sidecar

```bash
cd packages/sidecar
pnpm dev   # tsx watch, NDJSON on stdio
```

On startup the sidecar is ready to serve the `initialize` RPC (protocol v2+).
Drive it from another terminal with any NDJSON-aware client.

### Run the desktop

```bash
cd clients/taco-desktop
pnpm install
pnpm tauri:dev
```

Tauri WebView opens with the sidebar (workspaces + sessions) and a chat pane. The shared `taco-sidecar` process is launched by the Rust backend on first `workspace_ensure` and shared across all open workspaces (see [docs/02-architecture.md](docs/02-architecture.md) §2.8).

> Debug builds run from repo source; release builds run the staged bundle, handled by `stageSidecar.mjs`.

### First-launch prompts on macOS / Windows

Because the published binaries are not code-signed with a paid developer certificate, the OS may show a one-time "untrusted" prompt the first time you open Taco. Always download from a release published by the repo owner — do not bypass prompts for installers from anywhere else.

**macOS — Gatekeeper "cannot be opened because the developer cannot be verified":**

1. Close the prompt. Open **System Settings → Privacy & Security**.
2. Scroll to the bottom; you'll see *"Taco was blocked from use because it is not from an identified developer."*
3. Click **Open Anyway** next to that message, then confirm in the dialog.
4. macOS records your choice and will not ask again for that binary.

If you cannot find the "Open Anyway" button (it only appears for ~1 hour after the first blocked launch), or you prefer to clear the quarantine attribute by hand for an app you already trust, run:

```bash
# Clear the quarantine attribute from a single downloaded app.
xattr -dr com.apple.quarantine "/Applications/Taco.app"
```

Use `xattr -d com.apple.quarantine <file>` to clear the flag from a single file inside the bundle. The `xattr` command only manipulates extended attributes on the file you point it at — it does not weaken system security globally.

**Windows — SmartScreen "Windows protected your PC":**

1. Click **More info** in the SmartScreen dialog.
2. The dialog expands to show the publisher name (or "Unknown") and a **Run anyway** button.
3. Click **Run anyway** to launch the installer.

Do not disable SmartScreen or Windows Defender to get past the prompt. SmartScreen's reputation check warms up after the binary is signed in a future release — the "More info → Run anyway" path is the supported workaround until then.

If the prompt says **"This app has been blocked for your protection"** or **"This app couldn't be installed because it might be harmful"**, the installer's SmartScreen reputation has dropped below the OS threshold. Cancel and download a fresh copy from the official release page; do not override the warning.

## Delivering files and folders

Ask Taco to deliver a finished file or folder as an artifact. The agent calls
`publish_artifact({ path, kind: "file" | "directory", title? })` with a path
relative to the workspace. The chat card shows the saved copy: supported images
can appear inline, text and folder listings open in the card, and files can be
saved locally. Further edits to the originals do not affect the copy. Copies
normally expire after seven days or are removed when the chat is deleted.

Returning attachments to the original channel chat is experimental and off by
default. See [channel artifact configuration](docs/03-config.md#channel-artifacts).

## Protocol

Taco enforces a single `initialize` handshake (mandatory since v1.0; the v1 `sidecar.hello` push frame was retired in v2):

```
client sends:   initialize      { protocolVersion, clientCapabilities }
server replies: initialize      { serverVersion, serverCapabilities, instanceId, pid }
```

`initialize` must succeed before any other RPC is accepted; every other call returns `not_initialized` until it does.

Full wire spec: [docs/sidecar-protocol.md](docs/sidecar-protocol.md). Regenerate with `pnpm sidecar:docs` after RPC changes.

## Third-Party Integration

For extensions that run inside Taco, see the [extension authoring guide](docs/05-extension-authoring.md) and the [minimal example](examples/extension-minimal).

`@taco-ai/sidecar` is published to npm as a standalone process; any language with a stdio interface can drive it.

```bash
npm i -g @taco-ai/sidecar
```

| Language | Example | Description |
|----------|---------|-------------|
| Python | [examples/python-cli/](examples/python-cli/) | Zero deps, `subprocess.Popen` + stdlib |
| Node.js | [examples/node-tui/](examples/node-tui/) | Uses `@taco-ai/shared` typed client |

```typescript
import { TacoClient } from "@taco-ai/shared/node";
import { createDefaultSidecarSpawn } from "@taco-ai/shared/spawn";

const client = new TacoClient(
    createDefaultSidecarSpawn({ command: "taco-sidecar", args: [] }),
);

await client.start();
await client.handshake();   // protocol v2+: initialize RPC; returns InitializeResult
client.onPush((frame) => console.log("[push]", frame.method));

await client.workspaceList();
const { sessionId } = await client.sessionCreate({ workspace: cwd, initialPrompt: "hello" });
await client.sessionPrompt({ workspace: cwd, sessionId, text: "echo ping" });
```

## License

MIT — see [LICENSE](LICENSE).
