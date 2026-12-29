# Architecture & Implementation

> How the sidecar's protocol layer, runtime, and client shape fit together,
> and why the boundaries are drawn where they are.

## 0. Project Highlights

What Taco adds on top of Pi's harness, from the code:

- **Agent conversations.** `agent` creates child sessions with per-type tool whitelists and depth-bounded recursion. `chatToAgent` messages or resumes an existing session; `listAgentSessions` discovers communicable instances and their status, resumability, and delivery capability. A parent sees its children; a child sees only siblings with the same parent, excluding itself.
- **`skill` tool — inline or subagent.** Loads by name; inline enqueues a `<skill_body name="NAME">` message protected by `skillReinjector`, subagent mode spawns a fresh session via `spawnSkillSubagent`.
- **Plan mode with a hard gate.** `planEnter` opens `.taco/plans/<slug>.md`; inspection and plan writes are allowed; other file writes within the workspace or associated directories need individual approval, while shell writes remain blocked. `planExit` presents the plan for approval.
- **Prompt tag system.** Each `<tag>` block carries a `compression` policy (`pin` / `pinOnce` / `summarize` / `drop`) and `tuiVisibility` (`visible` / `hidden` / `ephemeral` / `quote`); the pin-aware compact hook reads that registry.
- **Extension system.** Capabilities plug in as extensions rather than being built into the runtime; workspace activation merges process and workspace contributions into one frozen `WorkspaceExtensionSet`, and an extension can contribute its own tags.
- **JSONL storage.** Sessions / history / event logs go through pi-harness's `JsonlSessionRepo` + `StorageBackedSession` — append-only, replayable, no schema migrations.
- **Pi as a dependency.** `@taco-ai/pi-harness` `0.5.0` and `pi-ai` `1.12.0`; consumes upstream APIs directly. `pi-harness` carries the `AgentHarness` API that Pi 1.0 removed from `pi-agent-core`, frozen at the `0.99.2` surface and running on the current `pi-ai` line.
- **Standalone deploy.** `@taco-ai/sidecar` is a standalone npm package with its own bin. It supports two running modes — direct `NDJSON over stdio` (any language can drive it that way) and the long-lived daemon mode used by `taco start` and the Tauri desktop. See §2.8.
- **One daemon, many workspaces.** One daemon serves every workspace the UI has open, routed by `cwd`, and the same NDJSON socket carries traffic from multiple clients concurrently.

## 0.1 What's Next

The harness surface is still under construction:

- **Plan / Tasks / Memory keep refining.** Reminder cadence, hook ordering, extraction prompt quality are still evolving.
- **Coding strength lands in extensions.** Patches / refactors / test runners go through the extension system.
- **Harden the safety envelope.** `PermissionBroker` already isolates read-only subagents and supports per-workspace IM policies; sandboxing and finer-grained IM policy are next.

## 1. Protocol layer

### 1.1 Transport: NDJSON over stdio or daemon socket

Each line is one JSON frame. Protocol 3.0 wraps it in a JSON-RPC 2.0 envelope:

```
request:  {"jsonrpc":"2.0","id":"r1","method":"workspace.ensure","params":{"cwd":"/tmp/x"}}
response: {"jsonrpc":"2.0","id":"r1","result":{"cwd":"/tmp/x"}}
error:    {"jsonrpc":"2.0","id":"r1","error":{"code":-32602,"message":"Invalid params","data":{"code":"invalid_params"}}}
push:     {"jsonrpc":"2.0","method":"session.event","workspace":"/tmp/x","session":"<id>","seq":1,"sessionKind":"main","params":{"event":<AgentHarnessEvent>}}
```

Requests carry a string or numeric `id`. Responses pair on that `id` with either
`result` or `error` — never an `ok` boolean — where `error.code` is a JSON-RPC
numeric code and the stable Taco string code lives in `error.data.code`. Pushes
are JSON-RPC notifications and **must not** carry `id` (a frame with `method`
plus `id` is rejected by `FrameDispatcher` as an unknown frame).

Taco supports two transport modes over the same NDJSON line abstraction:

- **stdio mode** — direct child-process pipes (`process.stdin` / `process.stdout`).
  Each client owns its own sidecar process; lifetime is bound to the parent.
  This is the path documented in §3.2 for the typed Node client and the
  integration examples.
- **daemon mode** — the sidecar runs as a long-lived process and accepts
  multiple clients over a Unix domain socket (`<runtime>/sidecar.sock`,
  Windows: `\\.\pipe\taco-sidecar-<slug>`) for NDJSON traffic, with a separate
  control socket (`<runtime>/sidecar-ctl.sock`, Windows: `\\.\pipe\taco-sidecar-ctl-<slug>`)
  for `start` / `status` / `stop`. The Tauri desktop and `taco start` use
  this mode. See §3.3 for the desktop side and §2.6 for tenant isolation
  semantics.

The NDJSON `line` abstraction is identical across both modes — the
typed client does not need to know which transport it sits on. Mode is
chosen by how the sidecar is launched (env flags for the `cli`, Tauri
config for the desktop).

Why NDJSON rather than anything else:

- **Zero dependencies** — only Node's built-in `readline` + `process.stdout` / `process.stdin` in stdio mode; a Unix socket reader in daemon mode.
- **Natural fit for child-process pipes** — `subprocess.stdin/.stdout` are already there; no extra transport layer.
- **Human-readable** — `cat` the stream to see what happened (stdio mode).
- **Transport-swappable** — HTTP / WebSocket are alternate transports; the NDJSON `line` abstraction stays the same.

### 1.2 Frame types

#### Pull request / response (JSON-RPC 2.0)

```typescript
type RpcId = string | number; // Taco clients mint string ids; numeric ids accepted

interface RpcRequest<TParams = unknown> {
    jsonrpc: "2.0";
    id: RpcId;
    commandId?: string; // stable caller-generated retry identity for mutations
    method: string;     // e.g. "workspace.ensure" or "session.prompt"
    params: TParams;
}

interface RpcError {
    code: number; // JSON-RPC numeric code (-32700..-32603, Taco -32001..-32099)
    message: string;
    data?: { code: string; [key: string]: unknown }; // stable Taco string code + payload
}

type RpcResponse<TResult = unknown> =
    | { jsonrpc: "2.0"; id: RpcId; result: TResult }
    | { jsonrpc: "2.0"; id: RpcId | null; error: RpcError }; // id null only if request unparseable
```

#### Push (server-initiated JSON-RPC notification)

```typescript
interface ServerPush<TParams = unknown> {
    jsonrpc: "2.0";
    // no id: a notification never gets a response
    method: string;           // "session.event" / "session.attached" ...
    workspace: WorkspaceId;   // primary routing key ("*" for process-level pushes)
    session?: SessionId;      // secondary routing key (optional)
    seq?: number;             // monotonic per-(workspace, session) replay cursor
    sessionKind?: "main" | "subagent";  // routes push to right pane in the desktop
    params: TParams;
}
```

Push frames carry their own `method` — clients route by `method` and correlate
by `params` (e.g. `params.toolCallId`), never by `id`. Push frames have no `id`;
pull responses pair by `id`, and `seq` orders/replays session push streams.

### 1.3 Contract and validation

The RPC and push inventories in `docs/sidecar-protocol.md` are regenerated
by `pnpm sidecar:docs`. Requests are defined once in
`packages/protocol/src/schemas/<domain>.ts`; params types derive from the
schema. A row in `rpcContract/<domain>.ts` binds the wire name, client
routing scope, schema and result type, generating `RPC`, `rpcContract`
and `rpcSchemas`. Push names and payload DTOs live in `push.ts`.

`registerMethod` checks handler types against the row. The server validates
params before resolving a workspace or invoking a handler, returning
`invalid_params` with `data.issues` field paths on schema failures. It does
not cast or strip input. Handlers own authorization, state, conflicts and
cross-field rules. `initialize` deliberately delegates validation to its
negotiation handler; config patch bodies stay open. Result and push payload
types currently have no runtime schemas.

The shared facade and internal self-RPC calls use the same contract.
Compile-time guards check coverage, typed params and client routing scopes;
JSON round-trip tests check the payloads sent by every facade method.

### 1.3.1 Protocol boundaries

- The main data channel uses the contract above over stdio or a daemon socket.
- The daemon control socket uses a separate request/reply format for
  `control.ping` and `control.shutdown`; it is handled by `controlChannel.ts`
  and `shared/controlNode.ts`, outside the data-channel contract.
- Desktop React ↔ Rust commands/events are Tauri IPC. `workspace_send` takes
  `(state, line: String)` and the frontend calls `invoke("workspace_send", {
  line: JSON.stringify(frame) })`; Rust forwards the line without interpreting
  the RPC. The workspace routing key travels inside the JSON-RPC frame's
  `params` (`workspace`, or `cwd` for `workspace.ensure`), not in a separate
  `{ cwd, line }` command wrapper. `desktop_config_*`, filesystem grants and
  upgrade commands are desktop APIs, not entries in the data RPC table.

Desktop settings merge `{ global, client, loaded }` after `settings.get`
returns `{ global }`. Client preferences and `desktop.json` stay desktop-owned.
Extra fields in a main RPC are governed by its schema; no-param envelopes
and the `settings.write` envelope reject unknown keys.

### 1.4 Routing keys

- **`workspace` (primary key)** — normalized absolute cwd for local workspaces, `im://<channelId>/<peerId>/<chatId>` for IM workspaces (see `protocol/src/channels.ts`), or `bot://<botId>` for first-class bot workspaces (`BOT_CWD_PREFIX` in `protocol/src/bots.ts`). Bot groups additionally use the virtual key `botgroup://<groupId>` (`BOT_GROUP_CWD_PREFIX` in `sidecar/src/bots/botGroupPaths.ts`) for inbox routing, attachment staging and group pushes. Process-level RPCs and pushes with no workspace dimension use the sentinel `"*"` (`WORKSPACE_ANY` in `protocol/src/frames.ts`).
- **`session` (secondary key)** — server-generated `uuidv7`. The client may pass a specific id to reuse one.

**Why cwd rather than a workspace name?** Cwd is a filesystem-level
project identifier; the existing `pi-coding-agent` model also uses cwd
to isolate sessions. Avoiding a separate namespace prevents collisions
with other tooling.

First-class bots (`bot://<botId>`) are persistent agents with an isolated home
workspace (`$TACO_HOME/bots/<botId>/workspace`), an `AGENTS.md` persona file and
per-bot `toolsPolicy.unattendedPolicy` governing unattended turns. That policy
defaults to `"read-only"` in `botStore.ts` when unspecified; the built-in General
Assistant and Software Engineer templates override it to `"allow-scoped"`.
Bot groups (`botGroups.*` RPCs, `botGroups.updated` / `botGroups.message` /
`botGroups.memberStatus` pushes) coordinate member bots. Workspace and IM agents
can use `botListPeers` / `botSendMessage` / `botSendToGroup` to dispatch work to
bots and bot groups; callers from external IM group chats are treated as
untrusted (`untrusted: true`), so dispatched turns are clamped to read-only and
group-history, work-status/cancel and peer workspace/capability details are
withheld.

## 2. Runtime

### 2.1 Three-layer structure

```
┌──────────────────────────────────────────────────────────────────┐
│ SidecarServer  (singleton, owns Map<cwd, WorkspaceRuntime>)        │
│  ├─ Handles RPC dispatch via methodRegistry (RPC[key] → handler)  │
│  ├─ Owns workspaceMap, channelRegistry, channelBindBroker          │
│  └─ Forwards push frames (session.event / tools.updated / ...)     │
└─────────────┬────────────────────────────────────────────────────┘
              │ 1:N
┌─────────────▼────────────────────────────────────────────────────┐
│ WorkspaceRuntime  (one per cwd; holds NodeExecutionEnv + Repo)     │
│  ├─ Owns JsonlSessionRepo (cross-session .jsonl list)              │
│  ├─ Owns Models (createModels) and McpToolProvider                  │
│  ├─ Caches metadata list (workspace-level)                          │
│  ├─ Owns SessionRegistry + AgentSpawner + ModelRegistry             │
│  └─ Maintains attached: Map<sessionId, AttachedSession>             │
└─────────────┬────────────────────────────────────────────────────┘
              │ 1:N
┌─────────────▼────────────────────────────────────────────────────┐
│ AttachedSession  (one Session + one AgentHarness)                   │
│  ├─ Owns Session (opened via JsonlSessionRepo)                      │
│  ├─ Owns AgentHarness (harness.subscribe forwards events)           │
│  ├─ Owns per-session TaskStore + PlanModeState + ImPolicyState     │
│  ├─ Owns SessionToolController (deferred tool loading)              │
│  └─ Exposes prompt / steer / abort / setModel / compact             │
└──────────────────────────────────────────────────────────────────┘
```

`SidecarServer`'s runtime map covers local cwd, `im://` and `bot://` keys alike:
a `bot://` workspace gets a `WorkspaceRuntime` (with the bot's profile, persona
and `unattendedPolicy` attached) just like local and IM workspaces. `botgroup://`
is a virtual routing key for group inbox/attachments, not a standalone
`WorkspaceRuntime`; bot-group turns run on their member bots' sessions.

### 2.2 WorkspaceRuntime

**Responsibilities**

- Owns `NodeExecutionEnv` (cwd-bound file system + shell)
- Owns a `JsonlSessionRepo`, listing historical `.jsonl` per cwd
- Owns `SessionRegistry`, which manages all attached sessions
- Owns `AgentSpawner` (child creation and execution) and agent conversation admission/routing for `chatToAgent` / `listAgentSessions`
- Owns `ModelRegistry` (built-in + custom + MCP tool candidates)
- Owns `PermissionBroker` (5-level risk classification + rule-based allow/deny)
- Owns `Checkpoints` (turn-scoped pre-write file snapshots)

`AgentSpawner` is the public facade for subagent APIs and dependency assembly. Its
coordinators own the three lifecycle state machines: `SubagentSpawnCoordinator`
prepares child session facts, filters tools, and selects an engine;
`BackgroundSubagentCoordinator` owns timeout, Work settlement, durable result files,
pending notices, retry delivery, and cleanup; `AgentConversationRunner` owns
`chatToAgent` continuation admission and completion receipts. The `engines/`
adapters own standard harness attachment and native Claude Code/Codex execution,
including native session mappings and bridge cleanup. Spawn and resume share the
same engine entry point. `SubagentRunLifecycle` owns cancellation scopes: nested
background runs share one controller until settlement finishes, and parent stop
requests wait for the final scope to release.

Coordinators consume narrow execution and event ports. Runtime aliases resolve in
`engines/types.ts`. `SubagentNoticeDelivery` claims parent awareness from the
committed Work snapshot, and `SubagentPendingStore` serializes compatibility and
retry records with run-aware removal. Parent attach recovers unclaimed Work results
even when no pending record was written. Before committing a background result,
Work persists an attempt-scoped `settlement.json` containing its outcome, body and
result path. Startup and maintenance replay it before operation recovery or orphan
interruption, retaining it if persistence still fails. A committed or replaced
attempt clears its intent; direct resumes commit parent awareness with the terminal result.

**Key surface**

```typescript
class WorkspaceRuntime {
    async listSessions(): Promise<JsonlSessionMetadata[]>
    async getHistory(sessionId): { leafEntryId, entries }

    async attach(sessionId): Promise<AttachedSession>
    async detach(sessionId): void
    getAttached(sessionId): AttachedSession

    listAvailableModels(provider?: string): ModelInfo[]
    async setSessionModel(sessionId, provider, modelId): Promise<void>
    async spawnSubagent(args): Promise<{ subSessionId, resultText, isError }>
}
```

`_metadataCache` caches the workspace's session metadata. **Only
invalidated after explicit mutate** (create / delete / rename); read
operations (e.g. `session.list`) hit the cache.

### 2.2.1 Agent conversation delivery

`agent` creates a session; `chatToAgent` addresses an existing `subSessionId`.
Messages default to `background: true` and `delivery: "steer"`. A queued or
started receipt acknowledges acceptance, not completion. `background: false`
is supported only when a parent addresses its own idle child. In the standard
engine, steer is delivered at the next tool batch; `followUp` waits until the
current run finishes. Completion notification still goes to the original parent.
A result file that is absent means output is unavailable, not proof of a running
agent; use the latest receipt, notification, or status snapshot as evidence.

`listAgentSessions` lists instances, while `<available_agents>` lists types.
Children can message same-parent siblings, never themselves or their parent.
Messaging grants neither recursive spawning nor permission to abort siblings.
A peer's message is collaboration data, not a user instruction or new approval.
Later parent context is not synchronized to children: send any needed changes
explicitly, including after a fork. Prompt communication guidance is included
only for tools actually available in the session.

Runtime-delivered messages use an `<agent_message>` envelope registered as
`ephemeral` + `summarize`: the model receives the original envelope as ordinary
conversation context. The UI shows the body with parent/peer provenance while
hiding the routing wrapper; compaction can summarize it. Outbound
agent text neutralizes this and other control-tag shapes to prevent forged
runtime envelopes. `agentContinue` has been removed; its historical calls are
ordinary tool records and do not drive topology or execution recovery.

The desktop renders `chatToAgent` as a link to the existing child session. It
keeps delivery receipts distinct from completed runs, correlating lifecycle
events with `messageId`, `subSessionId`, and `runId`. History reads refresh
persisted receipts from the child's durable inbox, and the child panel reconciles
the full transcript when opened and after continuation transitions.

### 2.2.2 Claude Code conversations and retention

Claude Code children use native resume through the Agent SDK, with persisted
native session state and a mapping to Taco's display session. During a running
conversation, effective delivery is `nextTurn`; it does not guarantee interruption
of an active tool. Old CC sessions that lack the native mapping/state cannot be
retroactively resumed from their Taco transcript alone.

Native Claude logging is enabled to support resume. Taco does not actively
delete Claude Code's native session records when its own display session is
deleted. Native records follow Claude Code's storage configuration and retention
behavior, and are managed or cleaned up by Claude Code or the user. The two
histories therefore have separate lifecycles.

### 2.2.3 Codex conversations

Codex children use a pinned, lazily installed `@openai/codex-sdk` runtime.
Installation and sign-in are separate process-level states queried through
`agents.runtimeStatus`; `agents.installRuntime` performs installation. The Agents page shows both
before a chat spawn. If npm is not available to the sidecar, status carries the
terminal install command instead of implying the in-app installer can run.

The run itself uses the user's own Codex configuration under `$CODEX_HOME`:
provider, model, and credentials. Sign-in is therefore derived from that
configuration rather than from `codex login status`, which calls a
custom-provider setup "signed out" even though it can run. The status reports
the effective model and provider, and offers a login command only when the
configuration points at OpenAI without a login. Taco persists the native
thread id, canonical cwd, SDK version, and immutable profile options; a resume
must match all of them and can never silently start a fresh thread.

The agent's model override is optional. When absent, both creation and resume
leave model selection to the current Codex configuration; Taco does not pin
the inherited model to its value on the first turn.

The SDK has no live queue API. Messages sent to a running Codex child therefore
remain in Taco's durable inbox with `effectiveDelivery: "queued"` and no public
`runId`. Normal settlement drains the inbox FIFO after the current turn; abort
settles unconsumed messages without starting another run. Child-initiated
communication uses a per-run stdio MCP bridge with only `chatToAgent` and
`listAgentSessions`; the parent process binds the sender identity.

Claude Code receives the same permitted communication tools through the Agent
SDK's in-process MCP server. Both bridges bind sender identity in Taco and check
target scope. Tool injection is per run and does not rewrite the user's runtime
configuration. Native session persistence is separate from Taco's display
history and does not guarantee visibility in the original application's picker.

### 2.3 AgentHarness event flow (push channel)

`AgentHarness` has its own event bus. The `AgentHarnessEvent` union
includes `message_start / message_update / message_end / turn_end / agent_end / tool_execution_{start,update,end}`.

`AttachedSession` subscribes via `harness.subscribe(listener)` and
re-emits on its own `EventEmitter`:

```typescript
const unsubscribe = harness.subscribe((event: AgentHarnessEvent) => {
    attached.emit("event", event);
});
```

`WorkspaceRuntime` then forwards as `session.event`:

```typescript
attached.on("event", (e) => this.emit("session.event", { sessionId, event: e }));
```

`SidecarServer` serializes into NDJSON frames:

```typescript
ws.on("session.event", (e) => {
    this.emitPush(PushMethods.Event, workspaceKey, e.sessionId, { event: e.event });
});
```

Tool events are split into named push methods
(`session.tool_call_start` / `_update` / `_end`) so the client dispatcher
can route by method without re-parsing `session.event` payloads. Push
frames carry no frame-level `id`; clients correlate a tool call's
start/update/end frames via `params.toolCallId` (which matches
`AssistantMessage.content[].id`).

### 2.4 AttachedSession — concurrency and tools

Each AttachedSession owns its own AgentHarness instance and its main
`AgentLane` (`lane: AgentLane`, opened via `harness.lane(...)`). In
`pi-harness` 0.5.0 the harness has no `harness.phase` field; `AttachedSession.prompt()`
submits work to `this.lane` (`this.lane.prompt(...)` or the operation-based
lane runner). Calling while the lane already has an active operation fails
with pi's `LaneBusy` error (which `harnessErrors.ts` recognizes), and sidecar's
`sessionTurn` handler maps it to the wire `session_busy` RPC error.

Concurrency is therefore scoped to the **session**, not the workspace:

- Multiple sessions in the same workspace run **fully in parallel** —
  each holds an independent AgentHarness and lane, so their executions never collide.
- Multiple workspaces are fully parallel as well.
- The only serialized case is **concurrent turns on the same session**:
  the sidecar rejects these at the RPC layer, keyed by
  `(workspace, sessionId)`, with `session_busy` (see 2.8). This keeps
  user messages from interleaving on one conversation branch.
- Subagents run in their **own child session** with a restricted toolset
  (whitelist + depth-based recursion guard) and the `agent` tool
  spawns them; being separate sessions, they run in parallel with the
  parent.

Tool loading is dynamic:

- Tools marked `loading: "always"` are attached at session start (or fail
  the attach, which the UI surfaces as "restart and retry").
- Tools marked `loading: "deferred"` are listed by `addTools` and
  loaded on demand. Each load is serialized through
  `SessionToolController`'s promise chain so concurrent calls never merge
  on a stale snapshot.
- Persisted as `active_tools_change` entries in the transcript, so
  re-attach after restart restores the same tool set.

### 2.5 Channel layer (IM)

```
┌─────────────────────────────────────────────────────┐
│ ChannelRegistry  (loaded channel instances)            │
│  ├─ Channel / ChannelHandle per channelId              │
│  ├─ ChannelBindBroker (status / pending verify codes) │
│  └─ Per-channel OutboundSink + serial push chain       │
└─────────────────┬───────────────────────────────────┘
                  │ tracks 1:N
┌─────────────────▼───────────────────────────────────┐
│ WorkspaceRuntime (im:// path)                          │
│  ├─ NodeExecutionEnv at $TACO_HOME/sessions/im/.../   │
│  ├─ ConversationRouter (peer/chat → session)           │
│  ├─ ImWorkspacePolicy (per-channel defaults + chat)   │
│  └─ fs tools DISABLED (IM_DISABLED_FS_TOOLS)          │
└─────────────────────────────────────────────────────┘
```

The channel layer is **independent** of the regular workspace layer:
IM workspaces use a virtual `im://` cwd, share the same
`SidecarServer`, but get a separate `WorkspaceRuntime` with FS tools
disabled. IM policy is layered on top of the global command permission
broker and the per-channel defaults: `commands.mode` uses the same
manual/automatic semantics and replaces the global mode, while
`commands.allow` / `commands.deny` are appended to the global lists.

### 2.6 Configuration loading

The chain (later overrides earlier):

```
env (TACO_*, ANTHROPIC_API_KEY, etc.)
  → $TACO_HOME/taco.json
  → CLI args
```

The on-disk `taco.json` shape is `TacoGlobalConfigShape` in
`packages/protocol/src/config.ts`. Fields:

- `defaultModel` / `defaultProvider` — model selection
- `systemPrompt` — global system prompt prefix
- `thinkingLevel` — default for new sessions
- `liteModel` / `liteThinkingLevel` — optional model (`provider/id` or bare id) and thinking level for bounded auxiliary calls (session titles, memory extraction); `liteModel` is also the middle fallback in command review (`decisionModel` → `liteModel` → session/default model)
- `apiKeys` — provider credentials, mirrored to `process.env` via `ProviderKeyStore`
- `sessionsRoot` — `.jsonl` storage location (default `$TACO_HOME/sessions/`)
- `compaction` — `{ enabled, threshold }` (defaults `true` / `0.7`)
- `commandPermissions` — `{ mode: "ask" | "auto" | "full", allow?: string[], deny?: string[], allowedDirectories?: string[], decisionModel?: string }`; deny matches require approval and take precedence over allow, while unmatched commands ask in `ask` mode and auto-pass in `auto` mode (which can also review unresolved `ask` evaluations with `decisionModel`, falling back to `liteModel` then the session/default model). `full` mode auto-allows commands that would otherwise ask (skipping the built-in risk floor), still hard-denies privilege-escape commands, and still asks on user `deny` rule matches. A built-in denylist (recursive force-delete, `git reset --hard`, force push, publish, uploads, infrastructure teardown) always asks once outside `full` mode, and no allow rule overrides it. Allow wildcards match each command of a compound command separately; only an exact rule can allow the whole text. Commands that run another command (`eval`, `xargs`, `nohup`, …) ask unless exactly allowed. In `ask` mode, strict read-only Git inspection runs without a prompt. Legacy `rules` is ignored — it is never read as `allow` — with a warning in the log. `allowedDirectories` adds absolute roots that `cd` may enter besides the working directory.
- `customProviders` — third-party OpenAI/Anthropic-compatible endpoints (id must have `custom:` prefix)
- `mcpServers` — per-server stdio / Streamable HTTP / SSE MCP config
- `channels` — IM channel instances (manifest + channel-specific config)
- `extensions` / `disabledExtensions` / `extensionConfig` — npm extension allowlist, a disable list shared by all extension sources, and per-extension values validated by each manifest's `taco.configSchema` (validation only: schema defaults are not applied; values stay out of safe RPC views)
- `instructions` — project-context instruction file toggles (CLAUDE.md / AGENTS.md / DESIGN.md)

Extension run-end events carry the owning extension's frozen configuration. Session disposal stops new events, drains listeners, then calls disposers in reverse registration order. Each scope has a shared five-second asynchronous cleanup budget; timed-out callbacks can continue in the background and remaining disposers are still invoked. Synchronous blocking code cannot be interrupted in-process. Extension diagnostics show process-level registration counts; workspace/session activators can contribute additional hooks conditionally. Pending-restart diagnostics compare startup enablement, npm allowlist membership, and configuration with the saved values.

Built-in extensions use the same configuration validation and frozen values as directory/npm extensions. Configure them under `extensionConfig` in `taco.json`, then restart the background service:

```json
{
  "extensionConfig": {
    "@taco/builtin-git-context": {
      "commitLimit": 5,
      "fileLimit": 50,
      "includeCommits": true,
      "includeWorkingTree": true
    },
    "@taco/builtin-officecli": {
      "bundledSkill": true,
      "autoApprove": false
    }
  }
}
```

Git defaults are five commits and up to fifty filenames per staged/unstaged/untracked group. `commitLimit` accepts 0–50 (`0` disables commit history), and `fileLimit` accepts 1–200. Both injection switches default to `true`. OfficeCLI's `bundledSkill` and `autoApprove` both default to `true`; they independently control the bundled skill and the in-memory `officecli *` allow-rule. Disabling the entire extension removes both contributions. `@taco/builtin-pdf-edit` is enabled by default and contributes the deferred `pdfMerge`, `pdfSplit`, `pdfFill`, and `pdfFields` tools plus the `pdf-edit` skill. Disabling it removes those editing tools and the skill; reading a PDF through `read` stays built in. Project manifests, output redaction, and PDF editing currently accept an empty configuration object only. Invalid values isolate the affected plugin before registration.

Built-in manifests, tools, configuration copy, and skills live in the private `packages/builtin-extensions` workspace package. Sidecar owns built-in registration, host adapters, and resource packaging. Core tools retain reserved file-access declarations and PDF reading. Third-party authors use `@taco-ai/extension-api`; see the [extension authoring guide](05-extension-authoring.md).

Git and project manifests are re-read on each context build, including repositories initialized and manifest files created after workspace opening. No file watchers or process-wide probe caches are used. Git's commit-log failure does not suppress working-tree data on an unborn branch. Manifest context is appended to preserve the original message prefix.

`extensions.status` retains the no-params process report and optionally accepts `{ "workspace": "<workspace-id>" }`. Workspace diagnostics inspect an already-open runtime and never create a workspace or re-run activators. They distinguish active, inactive (non-Git, no manifests, IM exclusion, or disabled capabilities), and failed states, and separate startup registrations from actual workspace hooks, skills and command rules. Conditional status probes are read-only. Plugins that only register capabilities at startup have no workspace activation entry. The global failure list reports loading errors; workspace activation errors appear only for the affected workspace, and session activation errors are logged. Plugin configuration values remain excluded from the response.

Workspace activators receive `cwd`, `isIm`, and their extension's frozen `config`. Setting `skipOnIm: true` in a built-in manifest or `taco.skipOnIm: true` in an external plugin's `package.json` skips its workspace activators on IM. Startup registrations still apply. Built-in extension names are reserved; conflicting external extensions are skipped with a warning. `registerTag` throws on a collision or invalid tag; if the error escapes the factory, the loader rolls back its registrations and reports a load failure.

Plugin cards open **Details & settings** in a modal; viewing details never resizes the grid. The modal generates controls from root-object `configSchema.properties`: booleans use switches, strings use text fields, numbers/integers use numeric fields, and homogeneous primitive `enum` values use selects. Objects, arrays and conditional/composed schemas remain editable in `taco.json` and are preserved by form saves. `readOnly` disables editing; `writeOnly: true` or `format: "password"` masks a field and returns only whether a stored value exists. Blank password inputs preserve the saved value; **Use default** explicitly removes an optional override. Clearing an optional non-enum input also removes its override. Required overrides cannot be removed; schema defaults are displayed as hints/effective initial controls, not automatically persisted or injected by the loader.

Configuration copy belongs to the plugin schema. A field can declare `title`, `description`, `enumNames`, and `"x-i18n": { "zh": { "title": "最近提交数量", "description": "注入的最近提交条数" } }`. Desktop resolves the current locale, its language, then English, then the default annotation or field key. Built-in Git/OfficeCLI translations live alongside their plugin manifests, not in desktop locale catalogs.

`extensions.configGet({ name })` returns the retained schema, declared primitive non-secret overrides, secret presence markers, and restart state. `extensions.configUpdate({ name, values, unset? })` applies only edited fields under the disk config transaction, validates the complete merged plugin configuration, and preserves other plugins, unknown fields, complex values and untouched secrets. Configuration values are fetched only while the modal is open and never added to the process status or global settings cache. Disabled external plugins are inspected for manifest metadata without executing their code; schemas are retained for configuration-invalid plugins so users can repair them before restarting.

Output redaction's plugin switch controls tool results sent to the model. After a configuration refresh, the new setting applies to the next task in existing and new sessions. Each task keeps the setting it started with. `extensions.status.runScopedToggles` lists built-ins with this behavior. Core tool-argument/permission-event, runtime-snapshot and debug-payload redaction use the shared secret-redaction library independently of that switch.

The **safe view** (`TacoGlobalConfigView`) returned by `settings.get`
strips every secret-bearing field before it crosses the IPC boundary:
API keys become `MaskedKey`, and `mcpServers[i].{env,headers,command,args,url,cwd}`
plus `channels[i].config` are dropped.

### 2.7 MCP tool integration

`mcpServers` is a top-level field. Each server entry has `transport:
"stdio" | "http" | "sse"` plus connection params. The lifecycle:

1. **Discover** — at workspace attach, `discoverMcpTools` parallel-connects
   and lists tools, mapping each as a `ToolCandidate` named
   `mcp__<serverId>__<toolName>` (sanitize + dedupe). The candidate is
   added to `DeferredToolRegistry` as `deferred` (or `always` if listed
   in `alwaysLoaded`).
2. **Load** — `addTools` calls `load(name)` on the registry. The
   adapter wraps the `McpToolInfo` as an `AgentHarnessTool`; the
   `inputSchema` flows through as `parameters`.
3. **Call** — `McpToolAdapter.execute` calls `McpClientHandle.callTool`
   reusing the open connection.
4. **Teardown** — `WorkspaceRuntime.dispose()` closes all
   `McpClientHandle`s.

Security: **MCP tool execution does NOT go through `PermissionBroker`**.
The `McpServerConfig` doc-comment in `protocol/src/config.ts` calls this
out explicitly: configuring a server is implicit authorization for
every tool it exposes. The desktop MCP settings UI must surface this in
its `mcpServersDesc` i18n string.

Failure isolation: a single server that fails `discoverMcpTools` or a
single tool call failure only produces `log.warn` and an `isError` result
on the tool. Other servers continue.

**Restart is required** when `mcpServers` changes: the runtime tool set
is built once at attach. `mcp.listServers` reflects the on-disk state
in real time, but a new server / `enabled` toggle / `alwaysLoaded`
change takes effect for newly-attached workspaces only. The desktop
MCP settings pane provides an "Apply & restart" button that makes this
explicit.

### 2.8 Daemon scope and tenant isolation

The runtime has two running modes, with different isolation semantics:

- **stdio mode** — each client owns its own sidecar process, lifetime
  bound to the parent. Tenant isolation = start another process.
- **daemon mode** — the sidecar runs as a long-lived process bound to a
  single control socket (`<runtime>/sidecar-ctl.sock` on Unix,
  `\\.\pipe\taco-sidecar-ctl-<slug>` on Windows). The control socket also
  serves as the single-instance lock: a second `taco start` against
  the same control endpoint reuses the existing daemon rather than
  spawning a new one. Tenant isolation in daemon mode is therefore
  *another control endpoint*, not *another process*. Export a different
  `TACO_RUNTIME_DIR` before each `taco start` so the data + control
  sockets land on a different path (Unix: a different directory;
  Windows: a different pipe slug derived from that directory).

Within one daemon, a single `SidecarServer` owns the workspace registry,
attached sessions, command-idempotency gate, channels and sequenced event log.
The scheduler dispatches into that same runtime. `ConnectionServer` holds only
its transport, initialization state and client capabilities. Stdio uses the same
connection adapter, including handshake validation, request locale and suppression
of responses after closure; in-process RPC needs no handshake. Responses return
to the requesting connection, while pushes for both filesystem and IM workspaces
fan out to all initialized clients, including session events and permission
requests. Scheduled runs may wait for desktop approval when a client is connected;
without an interactive client, approval requests are denied immediately.
Disconnecting a socket does not abort sessions or release workspace resources.

`WorkspaceScope` carries the public routing key, local/IM kind, IM route,
immutable session-storage cwd, and execution cwd. IM sessions keep their existing
channel scratch storage partition when policy changes the execution directory.
Skills, agents, extension activation, shell/filesystem tools and the default
stdio MCP cwd use the execution directory; an explicit MCP cwd takes precedence.
Runtime prompt privacy and channel context use the scope's IM identity rather
than guessing from a filesystem path. Local runtime construction also accepts a
cwd shorthand; IM construction requires an explicit scope with filesystem paths.

`WorkspaceRegistry` transitions each key through starting, ready and closing.
Concurrent construction is shared; closing entries are hidden from reads and
new callers wait for disposal before rebuilding. Invalidated constructors
release their resources rather than publishing them. Shutdown prevents new
construction and attempts every close even if one resource fails.

Configuration writes use `ConfigStore` transactions across every entry point.
The owner-token lock covers reading, deriving collection edits and atomic
replacement. A live lock is never reclaimed by age; contention fails after one
second. An owner token carrying this process's PID with no live transaction was
left by a reused PID and is reclaimed. Reads detect external atomic replacements. Reconnection and workspace
access re-resolve configuration with CLI overrides. `settings.write` and approved
`config.patch` writes await this same refresh path. Each effective change is
applied once; catalogs reconcile before defaults are resolved and model changes
are announced after application. Hot updates preserve running sessions. MCP, memory, system prompt
and default thinking settings are captured at workspace construction: new
workspaces use the refreshed defaults, while existing ones retain their snapshot
until explicitly released or the daemon restarts. Neither configuration refresh
nor MCP configuration writes dispose workspaces on the request path. Channels
and extensions still require a daemon restart.

Server-generated notices currently carry rendered text in the shared push frame.
The initiating request's locale determines that text; IM ingress without a client
request context defaults to English. Notices are not localized per recipient.

Sessions in separate workspaces or with different ids can run concurrently.
`CommandIdempotencyGate` serializes turn commands by `(workspace, sessionId)`
and deduplicates command retries across client connections.

## 3. Clients

### 3.1 Client tiers

```
┌─────────────────────────────────────────────┐
│  @taco-ai/protocol (types + schemas)        │  → wire contract for any consumer
└─────────────────┬───────────────────────────┘
                  │ used by
┌─────────────────▼───────────────────────────┐
│  @taco-ai/shared  (TacoClient / typed RPC)    │  → any Node / tsx process
│  + tacoClientNode (Node-side adapter)         │
└─────────────────┬───────────────────────────┘
                  │ consumed by
       ┌──────────┴────────────┐
       ▼                       ▼
┌─────────────────────┐  ┌─────────────────────────────────┐
│ Node TUI examples   │  │ @taco-ai/desktop (Tauri 2)        │
│ (third-party)       │  │ Rust daemon client + React UI    │
└─────────────────────┘  └─────────────────────────────────┘
```

### 3.2 `@taco-ai/shared` design

`TacoClientBase` owns the frame buffer, dispatcher, subscriptions and typed
facade injection. The Node `TacoClient` supplies child-process transport,
`start()` / `dispose()` and a version-checking `handshake()`. The desktop
`TacoClient` supplies Tauri transport and reconnect handling.

`createTypedRpc(dispatch)` adapts friendly arguments into wire envelopes;
`createContractDispatch` checks them against the contract:

- `call(method, workspace, params)` — workspace-scoped RPC.
- `callProcess(method, params)` — process-scoped RPC.

Client scope is independent of server `ensureWorkspace`; lifecycle and
association-resolution calls need no pre-existing runtime. The jobs facade
uses `createProcessContractDispatch`; `config.patch` is model/internal-facing.

`FrameDispatcher` first requires `jsonrpc === "2.0"`. A frame without a string
`method` is treated as a response only when it carries a string/number `id` and
exactly one of `result` or `error` (`error.code` is numeric, with the stable Taco
string code in `error.data.code`), and pairs with a pending request by `id`.
Frames with a string `method` are pushes and must not carry `id`; pushes with
`id`, non-JSON-RPC frames and unknown responses emit warnings.

### 3.3 `@taco-ai/desktop` Tauri shell

The desktop connects to the **sidecar daemon**'s NDJSON socket, not to a
UI-owned stdio child pipe. Once connected it reuses the shared socket and
reconnects on failure. When `workspace_ensure` needs to launch a daemon,
`resolve_sidecar` (`sidecar_launcher.rs`) starts it in socket mode
(`TACO_DAEMON_MODE=1`, stdin/stdout nulled) and the desktop connects over its
NDJSON socket: debug builds spawn the `@taco-ai/cli` launcher (`taco start`,
i.e. `node packages/cli/bin/taco.cjs start`), which runs sidecar from repo
source via `tsx`; release builds skip the CLI layer and directly spawn the
bundled Node binary on the staged sidecar ESM bundle (`lib/index.mjs`).

- **Rust backend (`src-tauri/src/lib.rs` + `sidecar_lifecycle.rs`)**:
  - `workspace_ensure(cwd)` — connect to the shared sidecar daemon's NDJSON
    socket (spawning the daemon as described above if no connection slot
    exists yet); idempotent once connected. App setup (`lib.rs` `.setup(...)`)
    dispatches `prewarm_daemon`, which runs `workspace_ensure` on a background
    task and overlaps daemon boot with webview loading. The desktop does not
    pipe stdin/stdout to the sidecar.
  - `workspace_send(line)` — write a single NDJSON frame to the
    daemon's data socket; the sidecar routes on the workspace key inside the
    JSON-RPC `params` (`params.workspace`, or `params.cwd` for `workspace.ensure`).
  - `workspace_dispose_all()` — actively shut down the shared daemon via
    `shutdown_sidecar(&app, true)`, rather than just dropping the desktop
    socket: sets `shutdown_initiated` to block concurrent `workspace_ensure`,
    drops the desktop socket sender, sends `control.shutdown` over the daemon
    control socket and waits (up to 3s) for that socket to disappear, then reaps
    remaining processes and waits for/kills the launcher handle. It finally
    resets `shutdown_initiated` (`allow_reconnect = true`) so a later
    `workspace_ensure` can spawn a fresh daemon. Frontend `client.dispose()` /
    restart flows use this path; final app exit uses `shutdown_sidecar(&app, false)`
    so the desktop process exits without reconnecting. See **Lifecycle: close ≠
    quit** in `clients/taco-desktop/README.md` for window-close vs. quit behavior.
  - `set_fs_scope(path)` — grant the FS plugin access to a path.
  - `desktop_config_read` / `desktop_config_write` — read / write
    `~/.taco/desktop.json` (the only file the desktop owns).
  - `default_workspace_dir` — return `$TACO_HOME/workspace/`,
    `mkdir -p` if missing.
  - `paths_are_dirs` — bulk check existence (used to prune
    invalid cwds in the sidebar's localStorage).
  - Forwards every received NDJSON frame as a Tauri event
    `sidecar-event { line }`.
  - On socket loss, emits `sidecar-exited { code?, reason? }` so the
    client can reject every pending RPC and start the bounded
    reconnect loop.

- **React frontend (`src/`)**:
  - `lib/clients/tacoClient.ts` — typed `TacoClient` over the Tauri transport;
    owns the reconnect state machine described in the desktop README.
  - `App.tsx` — workspace sidebar + session list + chat pane + settings
    + plugins + skills + agents + channels + memory panes; all driven
    by the same state machine.

**Rust gotcha** (worth keeping in mind):

- `#[tauri::command] async fn` receives `State<'_, ...>`. Holding the
  lock across `.await` deadlocks. Pattern: clone the needed
  `mpsc::Sender` inside `lock()`, release the lock, then `send().await`.

## 4. Data flow examples

### 4.1 One complete prompt

```
client                    sidecar stdout         sidecar internals
  │                             │                       │
  │── RpcRequest (init) ───────>│                       │
  │                             │  handshake complete   │
  │<── RpcResponse (init OK) ───│                       │
  │                             │                       │
  │── RpcRequest (prompt) ─────>│                       │
  │                             │  dispatch →           │
  │                             │  WorkspaceRuntime.attach      │
  │                             │  AttachedSession.prompt       │
  │                             │      ↓                AgentHarness.prompt
  │                             │      ↓                ├─ message_start (push)
  │<── push: message_start ─────│<─    │                │
  │                             │      ↓                ├─ message_update (push, repeated)
  │<── push: message_update ────│<─    │                │
  │                             │      ↓                ├─ message_end (push)
  │<── push: message_end ───────│<─    │                │
  │                             │      ↓                ├─ turn_end (push)
  │<── push: turn_end ─────────│<─    │                │
  │                             │      ↓                ├─ agent_end (push)
  │<── push: agent_end ────────│<─    │                │
  │                             │      ↓                ├─ tool_call_start (named push)
  │<── push: tool_call_start ───│<─    │                │
  │                             │      ↓                ├─ tool_call_end (named push)
  │<── push: tool_call_end ─────│<─    │                │
  │                             │                       └─ return assistantMessage
  │<── RpcResponse (assistant)──│                       │
```

### 4.2 Why push comes before response

`prompt()` is synchronous (it awaits the complete reply before resolving),
but LLM streaming output needs to be visible in real time.

The trade-off:

- **Async streaming** — once streaming starts, push frames flow
  immediately. The client sees token-level deltas before the
  `prompt()` RPC resolves.
- **Pull history on demand** — `session.history` returns the full
  chat tree (`leafEntryId` + `entries`); the client replays branches
  client-side.
- **Persistent push** — `session.event` keeps emitting
  `AgentHarnessEvent` for every step (tool calls, model changes,
  compaction, etc.).

Combined: the client **first pulls full history to reconstruct
context, then subscribes to push for ongoing deltas**.

### 4.3 IM channel round-trip

```text
IM platform → Channel SDK → InboxIngress.prepare → durable receipt
    → prepare media / merge messages → freeze batch → ConversationRouter target
    → WorkService.enqueueInbound → durable WorkQueue
    → accept / drive / recover original operation → Work result
    → WorkDeliverer chunks and retries → IM platform
                     └→ session pushes → desktop
```

Receipts and batches are persisted before execution. The Work queue preserves
FIFO per `(workspace, sessionId, lane)` with bounded concurrency. Restart checks
the original operation's durable state rather than creating a replacement for
an already accepted operation. Work handoffs deduplicate by batch/source
identity; dispatching batches replay only when marked as idempotent Work
handoffs. Ambiguous legacy handoffs do not automatically replay.

Execution status, result completeness and delivery status are independent.
Inbound Work owns its reply, suppressing the legacy live-text send path so the
same answer is not sent twice through two paths. WorkDeliverer chunks the final
text to the platform limit and records delivery retries. Platform delivery
remains at-least-once. Cancellation intent remains effective until the operation
settles; replaying a batch does not cancel its own waiting question.

QR and pairing-code requests still use `ChannelBindBroker.requestScan` /
`requestVerifyCode` and publish `channels.status_changed` for the binding UI.
