# Configuration Guide

> How to install Taco and configure the sidecar / desktop.

## 1. Install

```bash
cd taco
pnpm install
pnpm protocol:build && pnpm shared:build && pnpm extension-api:build
```

`pnpm install` resolves the workspace packages (`@taco-ai/sidecar`,
`@taco-ai/shared`, `@taco-ai/desktop`) and pulls
`@taco-ai/pi-harness`, `@earendil-works/pi-ai`, and
`@modelcontextprotocol/sdk` from npm.

If pnpm reports `[ERR_PNPM_IGNORED_BUILDS]`, allow the build scripts in
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  '@biomejs/biome': true
  '@google/genai': false
  esbuild: true
  protobufjs: false
```

### 1.1 System service registration (release builds only)

On the first launch of a non-debug desktop build, the setup flow runs
`taco install` to register the sidecar as a system service so it
survives logout / reboot. The CLI does this silently on first launch;
nothing more is required from the user.

| Platform | Registration | Auto-restart on crash |
|---|---|---|
| macOS | LaunchAgent in `~/Library/LaunchAgents/` with `RunAtLoad` | ✅ (`KeepAlive`) |
| Windows | Per-user Task Scheduler task that runs at user logon (`ONLOGON`) | ❌ (not configured in this release) |
| Linux | `taco install` returns `unsupported platform` | ❌ |

`taco uninstall` removes the registration but leaves user data
(sessions, logs, `~/.taco/`) intact. Inspect state with `taco status`;
remove with `taco stop` and `taco uninstall`.

Linux users who need daemon-on-boot should write their own systemd
user unit. `taco start` itself works on Linux — the daemon will run as
long as the user is logged in.

## 2. Storage locations

Taco reads / writes the following filesystem paths. The base is
`$TACO_HOME`, defaulting to `~/.taco/`.

| Path | Owner | Description |
|------|-------|-------------|
| `$TACO_HOME/taco.json` | sidecar + desktop | Global config (`TacoGlobalConfigShape`). Permission `0600`. |
| `$TACO_HOME/desktop.json` | desktop only | Onboarding state, debug toggles. Not read by sidecar. |
| `$TACO_HOME/workspace/` | desktop | Default workspace cwd when the desktop has none. Created on first launch. |
| `$TACO_HOME/skills/` | sidecar + user | Global skills scan root. A **local main** session may `write` into it directly — no permission prompt, no shell fallback. IM and subagent sessions do not get this. |
| `$TACO_HOME/agents/` | sidecar + user | Global agents scan root. Same direct-write path and same restrictions. |
| `$TACO_HOME/sessions/--<cwd-slug>--/<timestamp>_<sessionId>.jsonl` | sidecar | Local session transcripts (`JsonlSessionRepo`), grouped by a slug of the workspace cwd (`/` `\` `:` → `-`, wrapped in `--…--`); `<sessionId>` is URI-encoded in the filename. |
| `$TACO_HOME/sessions/im/<channelId>/--<cwd-slug>--/<timestamp>_<sessionId>.jsonl` | sidecar | Per-IM-channel session transcripts (same slugged-cwd layout under the channel's sessions root). |
| `$TACO_HOME/sessions/bots/<botId>/` | sidecar | Bot session transcripts root (same slugged-cwd layout inside). |
| `$TACO_HOME/sessions/<sid>/tasks/` | sidecar | Per-session task store — a sibling of the transcript directories under `sessionsRoot`, not inside the transcript directory. |
| `$TACO_HOME/bots/<botId>/` | sidecar | Bot definition (`AGENTS.md`), isolated `workspace/` and bot state. |
| `$TACO_HOME/bot-groups/<groupId>/` | sidecar | Bot group definition, shared workspace and message log. |
| `$TACO_HOME/bot-templates/<id>/` | sidecar + user | User-created bot templates (`template.json`, `AGENTS.md`, etc.). |
| `$TACO_HOME/channels/<channelId>.json` | channel SDK | Channel credentials. Permission `0600`. Not in `taco.json`. |
| `$TACO_HOME/checkpoints/<workspaceHash>/` | sidecar | Turn-scoped pre-write file snapshots. `index.json` + content-addressed `blobs/<sha256>`. |
| `$TACO_HOME/im-workspace-policies/<channelId>.json` | sidecar | Per-channel IM workspace policy (`imPolicy.*`). |
| `$TACO_HOME/work/` | sidecar | Work records, attempts, results and delivery state. |
| `$TACO_HOME/work-queue/` | sidecar | Durable scheduled and inbound execution intents. |
| `$TACO_HOME/inbox/` | sidecar | Inbound IM receipts and frozen message batches. |
| `$TACO_HOME/artifacts/` | sidecar | Per-chat artifact snapshots and attachment delivery state. |
| `$TACO_HOME/vendor/` | sidecar + user | Optional external SDK installations. |
| `$TACO_HOME/memory/projects/<source-key>/` | sidecar | Topic memory keyed by workspace or full IM conversation identity. |
| `$TACO_HOME/logs/taco-desktop.log` | desktop | Rotating main log (10 MiB cap, 3 retained, `0600`). |
| `$TACO_HOME/logs/llm-dump.log` | desktop | Optional LLM payload dump (only when `TACO_DEBUG_LLM_PAYLOAD=1` and the user enables it). |

## 3. Global config (`taco.json`)

Model keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) are read directly
from `process.env` by pi-ai and are not part of Taco's override chain.
Taco's own merge order for the fields it owns is:

1. Env: `TACO_DEFAULT_MODEL`, `TACO_SESSIONS_ROOT` (lowest)
2. `~/.taco/taco.json`
3. CLI flags `--default-model`, `--sessions-root` (highest)

The `apiKeys` map (`anthropic` / `openai` / custom provider id → key)
crosses both worlds: it lives in `taco.json` but is written back into
`process.env` via `injectApiKeysToEnv`, so it acts as a fallback for
shell env. See `packages/sidecar/src/config/config.ts` for the merge
implementation.

The full schema is `TacoGlobalConfigShape` in
`packages/protocol/src/config.ts`. The masked view that crosses the IPC
boundary is `TacoGlobalConfigView` (strips secrets; see "Safe view"
below).

### Minimal example

```json
{
  "defaultModel": "claude-sonnet-4-5",
  "systemPrompt": "Be concise."
}
```

### Extended example (main fields)

```json
{
  "defaultModel": "claude-sonnet-4-5",
  "defaultProvider": "anthropic",
  "liteModel": "claude-haiku-4-5",
  "liteThinkingLevel": "minimal",
  "systemPrompt": "Be concise. You are a helpful assistant.",
  "apiKeys": {
    "anthropic": "sk-ant-...",
    "openai": "sk-...",
    "groq": "gsk-...",
    "deepseek": "sk-..."
  },
  "sessionsRoot": "/custom/path/to/sessions",
  "thinkingLevel": "medium",
  "memoryEnabled": true,
  "compaction": {
    "enabled": true,
    "threshold": 0.7
  },
  "commandPermissions": {
    "mode": "ask",
    "allow": ["git status", "ls *", "npm test *"],
    "deny": ["git push *", "rm -rf *"],
    "decisionModel": "claude-haiku-4-5"
  },
  "sandbox": {
    "enabled": true,
    "network": "allow",
    "allowToolchainCaches": true
  },
  "customProviders": [
    {
      "id": "custom:abcd1234",
      "name": "Local llama",
      "api": "chatcomplete",
      "baseUrl": "http://127.0.0.1:1234/v1",
      "models": [{ "id": "llama-3" }]
    }
  ],
  "providerExtraModels": {
    "minimax": [{ "id": "MiniMax-M3.1-Flash-Preview" }]
  },
  "providerHiddenModels": {
    "minimax": ["MiniMax-M2.7-highspeed"]
  },
  "userAgent": "my-gateway/1.0",
  "productName": "Acme",
  "artifactRetentionDays": 60,
  "mcpServers": [
    {
      "id": "dbx",
      "transport": "stdio",
      "enabled": true,
      "command": "node",
      "args": ["/opt/dbx/server.js"],
      "alwaysLoaded": ["query"]
    }
  ],
  "channels": [
    {
      "channelId": "example-personal",
      "manifest": { "name": "example", "version": "0.1.0" },
      "config": {}
    }
  ],
  "extensions": ["@taco/extension-foo"],
  "disabledExtensions": ["@taco/extension-bar"],
  "instructions": {
    "enabled": true,
    "files": { "claudeMd": true, "agentsMd": true, "designMd": false },
    "inheritToSubagents": true
  }
}
```

The output redaction switch applies to the next task after it is saved in the Plugins pane. A running task keeps the setting it started with. Other plugins still show pending changes until the background service restarts.

Local automatic sessions also support simple Bash `ls` path globs when
`commandPermissions.deny` is empty, for example `ls src/*.ts`, `ls src/*/`, and
`ls ./*`. Bare patterns must follow `--` (`ls -- *`) so filenames cannot become
options. This supports ordinary `*`, `?`, and character classes, excluding
globstar, braces, extended globs, and redirects. Loops, variables, command
substitution, and command runners such as `xargs` still require approval.
Manual, IM, plan, and read-only execution retain their existing restrictions.
Any configured deny rule disables this allowance to avoid hiding a denied
literal path behind a glob.

On Windows, rule matching follows command resolution: a rule for a bare name
(`mycli *`) also matches the same tool invoked with its executable
extension (`mycli.cmd`, `.ps1`, `.exe`, `.bat`), and an
extension-qualified rule matches the bare invocation. This applies inside
`cmd /c "…"` wrappers as well, whose inner command line is evaluated with the
same rules; deny rules widen symmetrically.

`commandPermissions.mode` supports `"ask"`, `"auto"`, and `"full"` (desktop
settings only; IM channel policies and `config.patch` only allow `"ask"` and
`"auto"`, and `decisionModel` is also configured only in desktop settings). In
`"auto"` mode, commands that static analysis marks `ask` (except user `deny`
rules, privilege-escalation blocks, protected Taco config paths such as
`taco.json`/`channels/`/`signing/`/`desktop.json`, and read-only contexts) are
first reviewed by a model using the fallback chain
`commandPermissions.decisionModel` (a configured native `pi-ai` classifier
model such as TypeSafe Jev, OpenAI Decisions, OpenRouter System One,
Cloudflare Workers AI, Baseten, or Vercel AI Gateway via `classify()`) →
`liteModel` → active session model → default model. When `decisionModel` is
unset or unavailable, Taco automatically falls back directly to `liteModel` →
active session model → default model. A valid
classifier `"ask"` verdict is authoritative and stops fallback; only missing,
unavailable, or failing classifier calls fall back down the chain, and only
explicit `"allow"` verdicts run without prompting. In `"full"` mode, all commands
run without prompting except user `deny` rules (`ask`) and privilege-escalation
commands (`deny`).

### Command sandbox (`sandbox`)

OS-level command sandboxing constrains `shell` subprocesses independently of
`commandPermissions.mode` (even in `"full"` mode, disabling the sandbox is an
explicit choice):

```json
{
  "sandbox": {
    "enabled": true,
    "network": "allow",
    "allowToolchainCaches": true
  }
}
```

- `enabled` defaults to `true` when unset. Changes take effect on the next
  `shell` command without restarting the sidecar.
- `network` (`"allow"` | `"deny"`, default `"allow"`): controls outbound
  network access for sandboxed commands (`(deny network*)` on macOS Seatbelt,
  `--unshare-net` on Linux `bwrap`). IM channel policies may override this per
  channel or per chat.
- `allowToolchainCaches` (default `true`): when enabled, local (non-IM)
  sessions allow pure package/build cache directories across common ecosystems
  (`~/.cache`, `~/.npm`, `~/.bun/install/cache`, `~/.yarn/berry/cache`,
  `~/go/pkg`, `~/.cargo/registry`, `~/.cargo/git`, `~/.m2/repository`,
  `~/.gradle/{caches,wrapper,daemon}`, `~/.ivy2/cache`, `~/.sbt/boot`,
  `~/.nuget/packages`, `~/.bundle/cache`, `~/.composer/cache`, `~/.conda/pkgs`,
  plus `~/Library/Caches`, `~/Library/pnpm`, `~/.matplotlib` on macOS and
  `~/.local/share/pnpm` on Linux) while keeping executable (`bin`) and
  config/hook paths (`~/.config`, `~/.local/bin`, `~/go/bin`,
  `~/.cargo/{bin,config.toml,config}`, `~/.gradle/init.d`, shell rc files, and
  `~/.gitconfig`) read-only whenever an ancestor such as `$HOME` is authorized
  (an explicit workspace inside one of those directories remains writable). On
  macOS, paths are blocked regardless of whether they exist; on Linux `bwrap`,
  missing protected config/hook files and directories under writable roots are
  temporarily bound as read-only placeholders for the duration of the command
  and automatically cleaned up on exit.
- **Tiered credential protection**: `$TACO_HOME/{taco.json,desktop.json,channels,signing}`
  are always blocked from read and write. Host sensitive directories (`~/.ssh`,
  `~/.aws`, `~/.gnupg`, `~/.kube`) are always write-blocked even if `$HOME` is
  authorized; reads are permitted in local interactive sessions (e.g. SSH git)
  and blocked in IM and unattended non-interactive Bot turns.
- **One-time unsandboxed retry**: when an interactive command fails under the
  OS sandbox with a likely denial error (and the session is not read-only,
  unattended, or `requireSandbox: true`), Taco can prompt the user for a single
  unsandboxed retry without storing a persistent rule.
- **IM fail-closed policy**: IM channel/chat policies can set
  `sandbox.requireSandbox: true` to refuse shell execution whenever sandboxing
  is disabled or unavailable on the host.
- **Codex subagents**: run under Codex's own native sandbox (default
  `"read-only"`) rather than nesting Taco's OS wrapper around the Codex CLI.
- **macOS**: uses `/usr/bin/sandbox-exec` (Seatbelt) to restrict writes to the
  workspace, verified linked Git worktree `gitdir` and shared
  `commondir/{objects,refs,logs}` (keeping `.git/config`, `config.worktree`,
  `.git/hooks`, and main checkout state read-only), associated/authorized
  directories, temp directories, and local toolchain caches. Remounts
  `$TACO_HOME` read-only when an ancestor is writable (re-allowing explicit
  writable subpaths such as `skills`/`agents`), write-blocks host config/hook
  paths under writable ancestors, and blocks read/write access to
  `$TACO_HOME/{taco.json,desktop.json,channels,signing}`.
- **Linux**: uses `bwrap` (bubblewrap) with PID/IPC/UTS namespace isolation,
  a read-only root, writable binds for authorized directories, verified linked
  Git worktree `gitdir` and shared `commondir/{objects,refs,logs}` (keeping
  `.git/config`, `config.worktree`, `.git/hooks`, and main checkout state
  read-only), and local toolchain caches, read-only remounting of `$TACO_HOME`
  and existing config/hook files/directories when an ancestor is writable, and
  credential masking. Missing protected config/hook files and directories under
  writable roots are bound via ephemeral read-only placeholders that are cleaned
  up when the command exits. Reports `bwrap_not_found` or `bwrap_userns_blocked`
  when unavailable (failed probes retry automatically after a short TTL).
- **Windows**: uses the bundled `taco-win-sandbox.exe` helper
  (`windows-restricted`, `isolationLevel: "basic"`) to enforce Job Object
  process-tree cleanup, Restricted Token privilege stripping, and Low-IL
  read-only enforcement without modifying repository NTFS ACLs. Full
  AppContainer workspace-write bounds, credential isolation, and outbound
  network blocking are not yet active, so `requireSandbox: true` stays
  fail-closed and `full` access keeps the unsandboxed warning. Reports
  `windows_helper_missing` or `windows_sandbox_failed` when unavailable.
- Desktop-settings only: `configPatch` and `config.patch` refuse modifications
  to `sandbox` so a model cannot disable its own containment boundary.

### Safe view (returned by `settings.get` / `settings.write`)

`TacoGlobalConfigView` strips secret-bearing fields before the value
crosses the IPC boundary:

- `apiKeys` → `MaskedKey` (provider prefix + last 4 chars)
- `mcpServers[i]` → drops `env`, `headers`, `command`, `args`, `url`, `cwd`
- `channels[i]` → drops `config`

A single provider key can be read back in plaintext with
`providers.revealKey` (protocol 2.2+). This keeps parity with the on-disk
trust boundary rather than widening it: the key already sits in plaintext
in `taco.json` on the same machine, readable by anything that can reach
the sidecar socket. The method returns one key per call and never logs it;
the bulk `settings.*` views stay masked. There is no plaintext surface for
`mcpServers` / `channels` secrets — re-enter those.

### Testing a provider

`providers.testConnection` (protocol 2.2+) sends one minimal chat turn through
the same pi streaming path a session uses, so a pass means the key, endpoint,
protocol and model id all work together — more than `providers.listModels` can
show, since many relays answer `/models` while rejecting chat, or the reverse.

Two param shapes: `{ providerId, modelId, apiKey? }` for a saved provider (the
key comes from the sidecar's store unless `apiKey` overrides it, so a key typed
in the detail panel can be tested before saving) and
`{ baseUrl, api, apiKey, modelId }` for the create-custom form. Probe failures
are a normal result, not an RPC error — `reason` is one of `auth`,
`not-found`, `rate-limited`, `timeout`, `network`, `error`, with the upstream
message in `message`.

The probe is deliberately cheap (one short turn, ≤16 output tokens, no retries,
20s budget) but it is a real request and costs tokens. Each probe runs in its
own provider collection and never touches the workspace catalog.

### Custom request identity (`userAgent`)

By default, every request to a model provider carries Taco's identity:

```
user-agent: taco/<sidecar version>
x-taco-sidecar-version: <sidecar version>
```

With `userAgent` set:

- `user-agent` becomes the value you supply;
- `x-taco-sidecar-version` is **not sent** — that header names Taco outright,
  so keeping it would defeat the purpose.

Anthropic OAuth on the main conversation path is the exception: pi-ai hardcodes
a `claude-cli/<version>` identity for those requests (overriding it would cost
Claude Code's OAuth beta features), so a custom `userAgent` is not applied
there. Auxiliary calls that bypass the harness (session titles, memory
extraction, `/v1/models` and provider-test probes) have no such SDK identity and
always send the configured value.

The value must be printable ASCII (0x20–0x7E) and at most 256 characters — it
lands in an HTTP header, so writes reject newlines and other control
characters. An empty value restores the default identity.

The setting lives under Settings → Providers & Models → Request identity. It
applies to new chats immediately; open chats pick it up on their next
reconnect.

This field needs protocol 2.21; a 2.20 daemon drops it on `settings.write`.

### Assistant identity (`productName`)

`productName` is the name the assistant calls itself with, in the identity line
of its system prompt:

```
You are the Acme assistant, an AI coding assistant.
```

To change the name, edit `$TACO_HOME/taco.json` and restart the sidecar.
There is no desktop setting for this field. Programmatic clients can use
`settings.write`; `config.patch` cannot change it. The default is `Taco`.
The sidecar reads the name at startup, and all standard-engine sessions and
subagents share that name until the next restart.

The name may contain letters, combining marks, numbers, ordinary spaces,
punctuation and symbols. After trimming and Unicode NFC normalization, it
may contain at most 80 Unicode code points. Control and format characters,
line breaks and `<`, `>`, `{`, `}` are rejected. An empty string or `null`
in a patch clears the override; leaving the field out keeps the stored value.

An invalid `productName` value in an otherwise valid `taco.json` logs a
warning and falls back to the default name. The file itself must be valid JSON:
when adding `productName` before another field, include a comma after its value.
If startup reports a JSON parse error, check the reported line and the line
above it, fix the syntax, then restart the sidecar.

This is the assistant's own name, not the product's request identity — that
one is `userAgent` above. It also does not rename the application: the
on-disk paths (`.taco`, `taco.json`), `TACO_HOME` and the built-in skill
names keep their existing spelling.

### Model lists on built-in providers

Built-in providers ship pi's static model list. Two fields edit that list
without forking the provider; both are keyed by built-in provider id
(a `custom:` id is rejected — custom providers own their list in
`customProviders[].models`) and replaced as a whole object on write:

| Key | Type | Meaning |
|---|---|---|
| `providerExtraModels` | `Record<id, { id, name?, contextWindow?, maxTokens?, input? }[]>` | Appended after the static list. They stream through the provider's own protocol and endpoint. |
| `providerHiddenModels` | `Record<id, string[]>` | Static ids removed from the catalog. The settings UI still lists them as `origin: "hidden"` so they can be restored. |

The two are independent: hiding a static id does not drop a user-added
entry with the same id. Empty arrays are rejected — remove the key instead.
Both fields need protocol 2.2; an older daemon drops them on write.

`input`, when present, is `"text"` and/or `"image"` (omitted means text only).
The same optional field exists on `customProviders[].models`. It needs
protocol 2.6; a 2.5 daemon drops it on write and still answers ok, so a saved
image switch would not stick.

`anthropicCompatibility` declares what a custom Anthropic gateway accepts. It
may sit on `customProviders[]` as the default and on one model as an override.
All three fields are optional booleans; leaving them unset keeps the current
request shape. A model overrides the provider field by field, and `false`
turns off a provider-level `true`.

| Field | Meaning of `true` |
|---|---|
| `forceAdaptiveThinking` | Send `thinking.type: "adaptive"` instead of `budget_tokens` |
| `allowEmptySignature` | Replay unsigned thinking as a thinking block with an empty signature. Enable only when the gateway accepts `signature: ""` |
| `supportsThinkingOff` | `false` does not send `thinking.type: "disabled"` for `off`. That avoids a 400 from some gateways; it does not guarantee the model stops thinking |


## 4. CLI flags

```
taco-sidecar [--default-model <model>] [--sessions-root <path>]
             [--system-prompt <text>] [--thinking-level <level>]
             [--anthropic-api-key <key>] [--openai-api-key <key>]
```

| Flag | Env counterpart | Default |
|------|----------------|---------|
| `--default-model` | `TACO_DEFAULT_MODEL` | none |
| `--sessions-root` | `TACO_SESSIONS_ROOT` | `~/.taco/sessions` |
| `--system-prompt` | — | none |
| `--thinking-level` | — | `off` |
| `--anthropic-api-key` | `ANTHROPIC_API_KEY` | `process.env` |
| `--openai-api-key` | `OPENAI_API_KEY` | `process.env` |

## 5. Global settings and source layers

`taco.json` remains global; there is no workspace-local `taco.json`. A workspace
can still own agents, skills and instruction files under its `.taco` directory.
The Agents and Skills panes distinguish these source layers:

| View | Source |
|---|---|
| Effective | The selected target's merged runtime catalog, including compatible Claude/Pi sources. |
| Global | Taco-owned `$TACO_HOME/agents` or `$TACO_HOME/skills`. |
| Workspace | The execution directory's `.taco/agents` or `.taco/skills`. |
| Builtin | Original packaged definitions, including enabled extension skills. |

Select a configuration target without changing the open chat. Explicit source
views expose definitions hidden by another layer. The Agent editor can create,
edit, move, rename and delete Taco-owned global/workspace definitions; builtin
and compatible external definitions remain read-only. A workspace agent overrides
an identically named global agent. Skills from compatible directories can appear
in Effective without appearing in the Taco-owned source views.

Associated directories grant execution/read/write access according to policy; by
default they do not merge their agents, skills, MCP servers or other configuration
into the target. Each associated directory can be granted the agents layer, the
skills layer, or both: once granted, that directory's `.taco/agents` /
`.taco/skills` become a configuration layer of the current workspace — readable,
usable, and editable in place. The precedence is workspace > associated >
global > compatible > builtin. IM conversations have no editable workspace Agent
layer. See the
[protocol's source-layer contract](sidecar-protocol.md)
for RPC scopes and memory inheritance.

### Scheduled jobs

Scheduled jobs live in the first configuration-modal group and bind to the actual execution target: a workspace, an IM conversation, or a bot. Taco matches `args.workspace` exactly; jobs are not inherited from associated directories, a parent repository, or other conversations, and never fan out implicitly to new targets.

**Current target** combines target-owned jobs with global built-ins. **Target only** restricts the list to the selected directory, IM conversation, or bot. **Built-in** shows the application-wide `memory-dream` singleton. Built-in jobs cannot be deleted, and disabling one requires confirmation because it affects every target.

**Machine overview** preserves machine-wide management with dimension, status, and text filters, plus disable, delete, and locate actions. Jobs whose directory or conversation is no longer registered remain visible as orphans: they can be disabled or deleted in place, but locating them never falls back to another workspace.

The detail pane includes recent runs, next-run time, Work results, and session navigation inline (including a shortcut to open an `agent.invoke` job's pinned session and an execution-options summary); list rows show natural-language schedules (with exact interval units and the raw cron expression on hover or in details) alongside `next run …` when available, falling back to last-run otherwise. `agent.invoke` jobs use a structured editor (name, prompt, preset cron / fixed interval with unit up to the 32-bit timer limit (~24.85 days) / custom cron, session strategy, and collapsible **Advanced options** holding enabled, run-on-startup, `max_runs` as Unlimited / Once (1 run) / Custom, and the failure breaker limit) — no command name or raw args JSON required; extra `args` keys are preserved on save. Switching between preset and custom cron preserves edits. The built-in `memory-dream` job shows structured DreamOptions plus a jump link to current-target memory consolidation, and edits its schedule and DreamOptions directly alongside enabled state and a read-only run-on-startup flag; saving applies across the whole app (disabling inside the edit dialog also prompts for global confirmation). Auto-disabled jobs distinguish circuit-breaker stops ("Re-enable and reset failure count") from completed `max_runs` ("Raise run limit"). Legacy non-`agent.invoke` jobs show read-only parameters and can be deleted (the server rejects toggling or editing them).

The sidebar config Dock shows a schedules banner with the active target's enabled non-builtin job count and breaker alert indicator; the topbar background-work popover also links to **Machine overview**. Global-disable confirmation is consistent between the schedules pane and the memory panel (manual consolidation never prompts). Job files live at `$TACO_HOME/jobs/<id>.json`; `next_run_at` is derived live from running timers and never written into job files.

### External subagent setup

| Runtime | Prerequisites | Runtime configuration |
|---|---|---|
| Claude Code | Local `claude` CLI and optional Agent SDK installed separately; usable Claude credentials. | User Claude settings; no managed installation card in Taco. |
| Codex | Install the pinned SDK runtime from Agents; npm is required for in-app installation. If unavailable, follow the displayed manual instructions. | User configuration under `$CODEX_HOME` (default `~/.codex`); an empty model override inherits it. |
| ACP | Any executable that serves the Agent Client Protocol over stdio (for example command `your-agent` with args `["--acp"]`). | The definition's own `acp:` block: command, args, env, cwd, model and a permission profile. |

Codex status separates installation from authentication. A third-party provider
with its own credentials does not require OpenAI login. Runtime sandbox,
approval policy and cwd belong to the agent definition; Taco checks the cwd
against the workspace and associated choices. Codex communication `tools`, when
set in the definition, are preserved by the editor; `[]` disables these bridge
tools and omission permits both `chatToAgent` and `listAgentSessions`.

An ACP agent definition names an arbitrary command, so it lives only in the
global layer (`$TACO_HOME/agents`) — workspace and associated directories may
not carry one. The agent owns its tools, model and credentials; Taco declares
no tool whitelist for it. The `acp.permissions` profile
(`read-only` / `workspace-write` / `danger-full-access`) is the cooperative
boundary: it answers the agent's `session/request_permission` callbacks by tool
kind, and file reads/writes the agent delegates to Taco are fenced to the
workspace and granted associated directories. An agent that never asks is never
gated. `acp.model` applies only when the agent advertises a model option in its
session configuration; otherwise its own default is kept. `acp.mcpServers`
(http/sse/stdio) are forwarded at session start.

All three runtimes retain native session identities for resume, separately from
Taco's display transcript. A native SDK session need not appear in the original
application's session list; visibility can depend on source and working directory.
An ACP resume re-spawns the command and calls `session/load` (or `session/resume`
when the agent advertises it); an agent that supports neither reports the session
as non-resumable (`canResume: false`), and continuing requires starting a fresh
agent explicitly.
For installation commands and retention details see the
[Sidecar runtime guide](../packages/sidecar/README.md#optional-dependencies).

## 6. Long-term memory

Project memories are Markdown topics under `$TACO_HOME/memory/projects/<workspace-key>/`;
user-level `MEMORY.md` supplies shared context. Project topic summaries enter the
model context, and the full topic text remains available to read when needed.

Use the Memory pane to review and edit topics, inspect recorded conversation
sources, and preview consolidation changes. Source metadata may be absent on
older topics; deleting a source conversation makes that conversation unavailable
without deleting the memory itself. Consolidation supports archive and restore;
purging an archive permanently removes those archived copies.

Automatic extraction is conservative: it may leave memory unchanged when a
conversation contains no supported, durable information. Memory updates are
separate from chat history, so an empty extraction does not mean a chat was lost.

### IM memory sources

Each full `im://<channelId>/<peerId>/<chatId>` identity owns a topic partition;
changing its execution directory does not merge topic memory with another chat.
IM inherits associated workspace topics read-only. The channel/chat policy's
`memory.inheritManagedGlobal` opt-in additionally reads topics from local
workspaces currently registered in that sidecar process, excluding associated
sources and other IM partitions. Human-maintained `MEMORY.md` stays shared.

The Memory pane marks inherited topics read-only. Model context summaries carry
`memoryLayer`, opaque `sourceId`, and `id`; the `memory` tool's `read` action
(or `memory.read` RPC) fetches the authorized full body. A source reference is
not a filesystem path or a grant: revoked associations and disabled inheritance
are checked on every read. Writes and consolidation target the current partition.
Old topics under the shared IM scratch identity are not copied automatically;
review them before selectively moving notes to conversation partitions.

<a id="channel-artifacts"></a>

## Channel artifacts (experimental)

In desktop Settings → Channels, enable “Send artifact attachments” for each supported channel. The choice is saved and takes effect immediately without a restart. `TACO_ARTIFACT_CHANNELS=<channel-id>` remains available as a startup default (comma-separated IDs); an explicit UI choice overrides the environment default. The target chat also needs an IM workspace policy with `tools.fsTools: "allow"` and `executionDir.mode: "per-chat"`.

Only artifacts from a verified inbound chat request and inside that request's dedicated output folder are sent back to the original chat. Folders are sent as ZIPs. Publishing from desktop, opening a preview, and saving a copy do not trigger delivery. A successful tool call indicates a saved snapshot, not a sent attachment. WeCom and personal WeChat attachments use a Taco-side 48 MB size cap. To enable personal WeChat, add its channel instance ID (normally `wechat`) to `TACO_ARTIFACT_CHANNELS`; the recipient must have messaged the bot first so the SDK has a conversation context. Validate attachments with the intended accounts before rollout.

Stopping or interrupting a turn prevents new delivery requests; it does not recall an attachment already queued. Turning delivery off does not interrupt a running turn. The next turn refreshes its tools, and the sender rechecks the channel setting and effective chat policy before sending.

### Artifact retention

Set `artifactRetentionDays` in global `taco.json` (positive integer; default **60**). `settings.write` applies changes without restarting; pass `null` to restore the default. The sidecar runs cleanup at startup and every 24 hours. This is not a backup: increasing retention cannot restore snapshots already removed under the previous seven-day policy. Existing storage quotas still apply.

- **History snapshots:** age starts at publication. Opening or downloading does not renew it. Pending or sending snapshots are protected until delivery settles.
- **Managed IM originals:** a turn can publish multiple items in one output folder. Each published file ages by its last modification, and each published directory by the newest modification anywhere in its tree. The turn folder's age never determines deletion; only empty wrappers are removed. Cleanup skips running turns, unpublished drafts, untracked older outputs, linked/replaced paths, project files and separately saved copies. Editing an original does not extend the life of its snapshot.
