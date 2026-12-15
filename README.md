<div align="center">

<img src="assets/taco.png" alt="Taco Logo" width="160" />

<h3>Protocol-First Agent Runtime &amp; Multi-Surface Workbench</h3>

<p>
  <strong>English</strong> · <a href="README.zh.md">中文</a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-C27856?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22-4975A1?style=flat-square" alt="Node >= 22" />
  <img src="https://img.shields.io/badge/Desktop-Tauri%202%20%2B%20React-365C8C?style=flat-square" alt="Tauri 2 + React" />
  <img src="https://img.shields.io/badge/Wire-NDJSON--RPC-2E7B43?style=flat-square" alt="NDJSON-RPC" />
  <img src="https://img.shields.io/badge/Editors-ACP%20Bridge-4975A1?style=flat-square" alt="ACP Ready" />
</p>

<p>
  <a href="#core-highlights">Highlights</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#protocol--integration">Protocol &amp; ACP</a> ·
  <a href="#repository-layout">Packages</a>
</p>

</div>

Taco is a protocol-first AI agent runtime and desktop workbench built on [`@taco-ai/pi-harness`](packages/sidecar/package.json) and `pi-ai`. A single long-lived sidecar daemon (`@taco-ai/sidecar`) exposes an **NDJSON JSON-RPC** surface over stdio or local sockets, letting the Tauri 2 + React desktop workbench, code editors via ACP (`@taco-ai/acp`), CLI tools (`@taco-ai/cli`), and external IM channels drive multi-workspace, multi-session agent conversations concurrently.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png" />
    <img src="assets/readme/hero-light.png" alt="Taco Desktop Tri-State Interface" width="100%" />
  </picture>
</p>

<details>
<summary><img src="https://img.shields.io/badge/Install_Note-Unsigned_Preview-C27856?style=flat-square" alt="Install Note" align="absmiddle" /> <strong>Installing from GitHub Releases?</strong> First-launch security prompts on <code>macOS</code> / <code>Windows</code></summary>

Because preview release binaries are not code-signed with a paid developer certificate, your OS may display a one-time prompt on first launch. Only download installers from official releases published by the repository owner.

**macOS — Gatekeeper ("cannot be opened because the developer cannot be verified"):**

1. Dismiss the dialog and open **System Settings → Privacy & Security**.
2. Scroll down to *"Taco was blocked from use because it is not from an identified developer."*
3. Click **Open Anyway** and confirm.

If the button has expired (~1 hour window), clear the quarantine attribute on the trusted app bundle:

```bash
xattr -dr com.apple.quarantine "/Applications/Taco.app"
```

**Windows — SmartScreen ("Windows protected your PC"):**

1. Click **More info** in the SmartScreen prompt.
2. Verify the dialog expands to show the **Run anyway** button and click it. Do not disable SmartScreen or Windows Defender globally; if Windows reports the app is blocked due to low reputation, cancel and re-download from the official release page.

</details>

---

## Core Highlights

### 1. Tri-State Unified Interface (`Workspaces · Channels · Bots`)

The desktop workbench keeps the outer window purely focused on conversation. A single topbar sliding capsule switches cleanly between three first-class modes without crowding the frame with nested navigation rails:

- **Workspaces** — Local codebases and Git worktrees with streaming execution traces, Plan mode gates, turn checkpoints, and inline sandboxed artifact previews.
- **Channels** — Bidirectional IM chats (WeChat, WeCom, and custom channel plugins) with per-workspace IM policies and session routing.
- **Bots** — Named autonomous assistants (`bot://`) and multi-bot collaboration groups with dedicated personas, scheduled jobs, and workspace delegation.

All static configuration (`Agents`, `Skills`, `Memory`, `Tools`, `MCP`, `Channels`, `Plugins`) lives cleanly in the bottom configuration dock and unified configuration modal, scoped to the active mode.

---

### 2. Structured Prompt Tag System (Visibility & Anti-Compaction Control)

Plugins and built-in subsystems inject structured `<tag>` blocks without polluting chat transcripts or losing critical context during long-running compaction cycles. Every tag is registered in a single `TagSpec` registry with two orthogonal policies:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/tag-pipeline-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/tag-pipeline-light.svg" />
    <img src="assets/readme/tag-pipeline-light.svg" alt="Taco Prompt Tag Visibility and Anti-Compaction Pipeline" width="100%" />
  </picture>
</p>

- **`tuiVisibility` (`visible` / `hidden` / `ephemeral` / `quote`)** — Separates model-facing context from client presentation. Internal directives such as `<instructions>`, `<memory>`, and `<skill_body>` remain invisible in chat while cited replies render as structured quote cards.
- **`compression` (`pin` / `pinOnce` / `summarize` / `drop`)** — Controls how tags survive context window compaction. For example, `<skill_body name="…">` uses `pinOnce` with `dedupAttr: "name"` so active skills stay intact across their first compaction without bloating context forever, while per-turn tags (`drop`) are stripped and freshly re-injected on the next turn.
- **Extension-Native** — Extensions declare their own custom tags via `@taco-ai/extension-api` and automatically inherit parser, visibility, and compaction semantics.

---

### 3. First-Class Bots, Multi-Bot Groups & Bidirectional IM Bridge

Taco treats standing assistants as first-class citizens alongside coding sessions:

- **Isolated Bots (`bot://`)** — Each bot owns an isolated workspace, `AGENTS.md` persona, avatar, reusable templates (with bundled `defaultJobs`), and proactive first-turn onboarding.
- **Multi-Bot Group Chats** — Coordinate specialized bots in one conversation with `@mention` routing, relay cutoffs to prevent infinite loops, quoted replies, and file attachments.
- **Scoped Workspace Delegation (`botDelegateToWorkspace`)** — Bots can safely delegate coding or analysis tasks into authorized local workspaces with optional Git worktree isolation and Work queue tracking.
- **Unattended Guardrails & IM Bridge** — Unattended bot turns, cron jobs, and IM-bridged chats default to `read-only` and can be explicitly scoped to `queue-approval` or `allow-scoped`. External IM channels (WeChat, WeCom, or custom SDK bridges) route straight into bots or groups with peer allowlists, echo-loop suppression, and rate limiting.

---

<a id="architecture"></a>

### 4. Protocol-First & Multi-Client Runtime (`NDJSON-RPC` + `ACP`)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/architecture-light.svg" />
    <img src="assets/readme/architecture-light.svg" alt="Taco Protocol-First Multi-Client Architecture" width="100%" />
  </picture>
</p>

- **One Daemon, Many Workspaces** — `@taco-ai/sidecar` runs either inline (`NDJSON over stdio`) or as a shared background daemon (`taco start`) routing concurrent clients by `cwd` over Unix sockets or Windows named pipes.
- **Editor Integration via ACP (`@taco-ai/acp`)** — Run `taco acp` to expose the live Taco daemon to any Agent Client Protocol compatible editor (Zed, JetBrains, Neovim) over stdio while keeping sessions, tools, and permissions unified.
- **Append-Only JSONL Storage** — Sessions, branching chat trees, and event logs are stored as append-only JSONL—replayable without schema migrations.

---

### 5. Complete Native Agent Runtime — External Agents as Subagents

Unlike thin "agent shell" wrappers that only put a UI in front of an external CLI, Taco ships a complete native agent runtime (`standard` engine) with its own tool loop, Plan mode, Tasks, Checkpoints, Memory, Prompt Tags, PermissionBroker, Skills, and Extensions.

- **External Agents as First-Class Subagents** — Rather than replacing the core runtime, external agents (`Claude Code`, `Codex`, and external `ACP` agents) participate as pluggable subagent runtimes orchestrated through Taco's unified `agent` / `chatToAgent` / `listAgentSessions` surface with native session resume and workspace boundaries.
- **Bidirectional Communication via MCP** — For `Claude Code` (in-process SDK MCP server) and `Codex` (per-run token-authenticated stdio/socket MCP bridge), Taco mounts its `chatToAgent` and `listAgentSessions` tools directly into the child runtime so external subagents can communicate back and coordinate with sibling agent sessions.

---

## Built-in Runtime Capabilities

| Capability | Summary |
|---|---|
| **Subagent Isolation & Guards** | Per-agent tool whitelists, recursion depth limits, `independent` / `fork` context modes, and native session continuation across `standard`, `claude-code`, `codex`, and `acp` runtimes. |
| **Plan Mode & Checkpoints** | `planEnter` / `planExit` enforce read-before-write approval gates around `.taco/plans/<slug>.md`; turn-level file snapshots enable instant checkpoint restore. |
| **Inline Sandboxed Artifacts** | `publishArtifact` renders single-file HTML, multi-file HTML directories (CSS/JS/ES modules), Markdown, CSV, and images directly inside chat cards, with optional IM channel delivery (see [channel artifacts](docs/03-config.md#channel-artifacts)). |
| **5-Tier PermissionBroker** | Classifies actions across 5 risk levels (`readOnly` to `privilegeEscape`) with `once` / `session` / `global` scopes, subagent inheritance, and per-workspace IM rules. |
| **Memory & Dream Consolidation** | Topic-based long-term memory (`MEMORY.md` + `projects/`) with background Dream consolidation and per-turn injection. |
| **Extensions & Deferred MCP** | Unified extension contract (`@taco-ai/extension-api`) plus stdio / Streamable HTTP MCP servers loaded on demand via `DeferredToolRegistry`. |

---

## Repository Layout

```text
taco/
├── packages/
│   ├── protocol/              # Wire contract (types, schemas, constants)
│   ├── shared/                # Typed Node client & daemon spawn helpers
│   ├── extension-api/         # Public TypeScript contract for extension authors
│   ├── builtin-extensions/    # Bundled extensions & skills (git, pdf, office, redaction)
│   ├── builtin-channels/      # Built-in IM channels (WeChat, WeCom, Channel SDK)
│   ├── sidecar/               # NDJSON-RPC agent runtime & daemon
│   ├── acp/                   # Agent Client Protocol bridge for editors
│   └── cli/                   # `taco` daemon supervisor & launcher
├── clients/
│   ├── taco-desktop/          # Tauri 2 + React tri-state desktop workbench
│   └── debug-console/         # Terminal debug client
├── examples/
│   ├── python-cli/            # Zero-dependency Python integration sample
│   ├── extension-minimal/     # Minimal extension authoring example
│   └── node-tui/              # Node.js TUI client using @taco-ai/shared
├── docs/                      # Architecture, config, protocol & extension guides
└── assets/                    # Brand logo & README vector assets
```

---

## Quick Start

### Option A: CLI & Daemon (`@taco-ai/cli`)

```bash
npm i -g @taco-ai/cli

taco start       # Start (or reuse) the shared daemon and print its socket path
taco status      # Inspect PID, uptime, and instance status
taco install     # Register as an OS service (macOS LaunchAgent / Windows Task Scheduler)
taco acp         # Serve an ACP-compatible editor over stdio
taco stop        # Gracefully shut down the daemon
```

### Option B: Run from Source

```bash
git clone <repo> taco
cd taco
pnpm install
pnpm protocol:build && pnpm shared:build && pnpm acp:build && pnpm extension-api:build
```

Start the sidecar in watch mode (`NDJSON` over stdio):

```bash
pnpm dev:sidecar
```

Or launch the Tauri 2 + React desktop workbench (the Rust backend automatically resolves and starts the shared `taco-sidecar` daemon; see [docs/02-architecture.md](docs/02-architecture.md)):

```bash
pnpm dev:desktop
```

---

## Protocol & Integration

### Handshake & Wire Spec

Every client begins with an `initialize` handshake before any other RPC is accepted:

```text
client → server:   initialize   { protocolVersion, clientCapabilities }
server → client:   initialize   { serverVersion, serverCapabilities, instanceId, pid }
```

Full wire specification: [docs/sidecar-protocol.md](docs/sidecar-protocol.md) (regenerate after RPC updates with `pnpm sidecar:docs`).

### ACP Editor Bridge & Extensions

- **Editors (ACP)** — Point your editor's ACP agent configuration at `taco acp` to share the same daemon, workspaces, and permissions as Taco Desktop.
- **Extensions** — See the [Extension Authoring Guide](docs/05-extension-authoring.md) and [examples/extension-minimal/](examples/extension-minimal/) to contribute custom tools, skills, prompt tags, and IM channels.

### Programmatic Clients

| Language | Example | Notes |
|---|---|---|
| TypeScript / Node.js | [examples/node-tui/](examples/node-tui/) | Uses `@taco-ai/shared` typed `TacoClient` |
| Python | [examples/python-cli/](examples/python-cli/) | Zero dependencies (`subprocess.Popen` + stdlib) |

```typescript
import { TacoClient } from "@taco-ai/shared/node";
import { createDefaultSidecarSpawn } from "@taco-ai/shared/spawn";

const client = new TacoClient(
    createDefaultSidecarSpawn({ command: "taco-sidecar", args: [] }),
);

await client.start();
await client.handshake();
client.onPush((frame) => console.log("[push]", frame.method));

await client.workspaceList();
const { sessionId } = await client.sessionCreate({ workspace: cwd, initialPrompt: "hello" });
await client.sessionPrompt({ workspace: cwd, sessionId, text: "echo ping" });
```

---

## License

MIT — see [LICENSE](LICENSE).
