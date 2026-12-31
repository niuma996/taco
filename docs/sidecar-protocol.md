# Taco Sidecar Protocol

> **版本**: 0.5.8 (Protocol 3.0)
> **传输**: NDJSON over stdio 或 daemon data socket
> **来源**: 源码为唯一权威来源——`packages/protocol/src/rpcContract/`（RPC method 名、参数、返回值与 schema）和 `packages/protocol/src/push.ts`（PushMethods）。v2 起客户端走 `initialize` 拿 server capabilities。

---

## Overview

`taco-sidecar` accepts newline-delimited JSON-RPC 2.0 frames over stdio or its
daemon data socket. Requests and responses pair by `id`; pushes are JSON-RPC
notifications (no `id`) and carry routing fields as extension members.

```
Client → Server  { "jsonrpc": "2.0", "id": "uuid", "method": "session.prompt", "params": { ... } }
Client → Server  { "jsonrpc": "2.0", "id": "uuid2", "method": "workspace.ensure", "params": { "cwd": "..." } }
Server → Client  { "jsonrpc": "2.0", "id": "uuid", "result": { ... } }     ← response
Server → Client  { "jsonrpc": "2.0", "method": "session.event", "workspace": "...", ... }  ← push
Server → Client  { "jsonrpc": "2.0", "id": "uuid2", "result": { ... } }    ← response
```

Taco extensions to the base envelope: `commandId` on requests, and
`workspace` / `session` / `seq` / `sessionKind` on push notifications. A
notification never carries an `id`, so a client never replies to one.
This is a JSON-RPC 2.0 superset: a parser that rejects unknown top-level
members will not accept these frames.

All frames are newline-delimited JSON. A line containing only whitespace is ignored.
JSON-RPC 2.0 profile rules: batch arrays (`[...]`) and requests with `id: null` are
rejected with `-32600 Invalid Request`; client-to-server notifications (frames without
an `id`) are silently ignored; no-params methods omit `params`.

---

## Wire Types

### Request

```typescript
interface RpcRequest<TParams = unknown> {
    jsonrpc: "2.0";
    id: string | number; // client-generated request/response correlation id
    commandId?: string;  // stable retry identity for deduplicated mutations
    method: string;
    params: TParams;
}
```

### Response

```typescript
type RpcResponse<TResult = unknown> =
    | { jsonrpc: "2.0"; id: string | number; result: TResult }
    | { jsonrpc: "2.0"; id: string | number | null; error: RpcError };

interface RpcError {
    code: number;    // JSON-RPC numeric code (see Error Codes)
    message: string;
    data?: {
        code: string; // stable taco code (e.g. "session_busy")
        [key: string]: unknown; // method-specific payload
    };
}
```

`id` is `null` only when the request could not be parsed.

### Push

```typescript
interface ServerPush<TParams = unknown> {
    jsonrpc: "2.0";
    method: string;        // push method name
    workspace: string;     // cwd of the workspace this push belongs to
    session?: string;      // SessionId; absent for sessionless events
    seq?: number;          // per-session replay cursor; absent for process-wide pushes
    sessionKind?: "main" | "subagent";
    params: TParams;
}
```

---

## Startup

Connection setup is a single `initialize` RPC. The server rejects every
RPC except `initialize` with code `not_initialized` until the handshake
succeeds, so clients must send it as their first call.

> **v1 → v2.** The `sidecar.hello` push frame that v1 used for liveness
> and identity is retired in v2. The readiness signal and identity
> fields (`serverVersion`, `pid`, `instanceId`, `protocolVersion`) now
> travel on the `initialize` response. v1 clients are not accepted
> against a v2 server.

### `initialize` (mandatory)

The client sends a single `initialize` request:

```json
{ "jsonrpc": "2.0", "id": "<uuid>", "method": "initialize", "params": { "protocolVersion": { "major": 3, "minor": 0 }, "clientCapabilities": { "uiLocale": "en" } } }
```

The server validates the client's protocol version with `isCompatibleClientProtocol`
(major must match exactly; client minor must be `<=` server minor). The response is:

```json
{ "jsonrpc": "2.0", "id": "<uuid>", "result": { "serverVersion": "<server-version>", "serverCapabilities": { "methods": [...], "pushes": [...], "channels": [...] }, "protocolVersion": { "major": 3, "minor": 0 }, "instanceId": "<uuid>", "pid": <pid>, "sessionFormatVersion": 3 } }
```

Clients run the mirror check, `isCompatibleSidecarProtocol`: major must match
and the server's minor must be `>=` the client's. A client therefore refuses an
older daemon outright instead of failing on a single RPC later — this matters
because a registered system-service daemon can outlive a desktop upgrade.
The same rule lets a 3.0 client connect to a later 3.x sidecar, so a client
must ignore a `session.event` whose `type` it does not recognize.

| Minor | Adds |
|---|---|
| 2.0 | `initialize` handshake replaces the `sidecar.hello` push |
| 2.1 | `session.cancelQueued`; `session.steer` returns `{ mode, entryId }` |
| 2.2 | `providers.revealKey`; `provider.listModels` `{ providerId }` shape and discovery for every protocol; `providers.list` `baseUrl` / `api` / `models[].origin`; `providerExtraModels` / `providerHiddenModels` config fields; `provider.testConnection` |
| 2.3 | `workspace.associations.get` / `.set` / `.resolve`; `config.patch`; the `workspace.associations_changed` push; `PermissionRequestKind` `config`; `AgentsContentResult.cwdChoices`; `ProviderView.models[].contextWindow` / `.maxTokens` |
| 2.4 | `memory.dreamRun` / `.dreamApply` / `.dreamDiscard` / `.dreamUndo`; `memory.restoreTopic`; `MemoryListResult.dream` / `.dreamScheduled`; `Job.builtin` and `JobHistoryEntry.summary` on `jobs.*` |
| 2.5 | `attachment.stage`; `attachments` on `session.prompt` / `.steer` / `.followUp` and `initialAttachments` on `session.create`; user `message` pushes and history carry `attachments` |
| 2.6 | optional `input` (`"text"` / `"image"`) on `ProviderView.models[]` and on `customProviders[].models` / `providerExtraModels` entries written by `settings.write`; image blocks on session prompts are mime- and size-bounded |
| 2.7 | optional `query` on `session.list` — a case-insensitive substring filter over the session title and id, applied before pagination so the cursor and `total` describe the filtered set |
| 2.8 | `work.list` / `work.get` / `work.retryDelivery` and the process-level `work.changed` push (the read-only overview of background Work) |
| 2.9 | optional `timeoutMinutes` on `agents.write` / `agents.content` — the wall-clock budget for a background spawn of that agent type; `maxTurns` and `timeoutMinutes` ceilings raised to 500 and 600 minutes |
| 2.10 | scheduled `agent.invoke` fires are tracked as Work: `WorkSummary.kind` adds `"scheduled"` with `jobId`; `WorkSummary.sessionId` is the overview's target and `parentSessionId` stays as a deprecated alias for older clients; `childSessionId` / `agentType` become optional; `JobHistoryEntry.workId` and `JobRunResult.workId`; RPC error code `aborted` for a turn stopped before it finished |
| 2.11 | `WorkSummary.sessionState` reports whether its target session remains available after deletion; Work results stay queryable and desktop navigation disables deleted targets |
| 2.12 | `waiting` Work status for askUser/planExit interactions; attempt-scoped continuation; permission requests appear as process-local Work projections and are cleared on daemon replacement. Clients that do not advertise `clientCapabilities.workWaiting` receive a compatibility projection (`running`, without waiting details). |
| 2.13 | `work.cancel` targets the displayed `attemptId`; `work.delete` removes terminal records through a durable tombstone. Optional `attemptId` / `canCancel` fields support method-gated controls. |
| 2.14 | Optional Agent layer selectors for `agents.list` / `agents.content` / `agents.delete`, `previousScope` for shadowed edits, and optional Skill provenance. Calls without these fields retain the effective-catalog behavior. |
| 2.15 | `peer` scope for IM directory associations (most specific conversation → peer → channel); optional `name` / `updatedAt` on `channels.listConversations` entries; optional `execution` on `session.attach` results; `channels.conversations_changed` also fires on IM session rename and on route removal. |
| 2.16 | Optional `scope: global / workspace / builtin` on `skills.list` and `skills.content`; `builtin` source selection on `agents.list` and `agents.content`. Explicit sources expose original definitions before cross-layer overrides; omitted scope preserves the effective catalog. Agent write/delete scopes remain `global / workspace`. |
| 2.17 | Layered `memory.list`: optional `memoryLayer` / `memoryLayerKey` / `readOnly` on topics and `memorySources` on the result. `memory.deleteTopic` accepts an optional current-layer selector. IM policy accepts optional `memory.inheritManagedGlobal`; absent means off. New clients read associated workspace memory automatically and expose Taco system memory only when the resolved channel policy opts in. |
| 2.18 | `memory.read` retrieves a topic by `memoryLayer`, opaque `sourceId`, and `id`. Context summaries and `memory.list` expose usable source references; every read rechecks live source authorization. |
| 2.19 | `extensions.configGet` / `extensions.configUpdate`; optional `workspace` on `extensions.status`; `ExtensionsStatusResult` adds `workspace` / `disabledEntries` / `pendingRestart`, and `ExtensionStatusEntry` adds `contributions`. |
| 2.20 | `git.inspect`, `git.init` and `worktree.list`; local Git availability, repository metadata, worktree inventory and uncommitted file status. |
| 2.21 | Optional `userAgent` on the global config (`settings.get` / `settings.write`); a custom outbound User-Agent replaces `taco/<version>` and suppresses the `x-taco-sidecar-version` header. A 2.20 daemon drops the field on write. |
| 2.22 | `worktree.create` / `worktree.remove`, optional `managed` inventory metadata and the process-level `worktree.changed` push; a 2.21 daemon lacks the mutation methods and notification. |
| 2.23 | Explicit `worktree.cleanup`, verified inventory `projectRoot` and optional `orphaned` markers for stale or unowned paths. |
| 2.24 | Process-level `worktree.handoff` notification for agent-created managed worktree sessions. |
| 2.25 | Verified missing checkouts support metadata-only removal with `forgetMissing`. |
| 2.26 | Optional `productName` in `settings.get` / `settings.write`, applied on sidecar restart. A 2.25 daemon drops the field on write. |
| 2.27 | User messages may carry ordered `userSegments` (author text and attributed quotes) in live events, history and snapshots. A delivered quoted file appears in its quote segment, not again in `attachments`. A 2.26 daemon cannot supply quote-only bubbles. |
| 2.28 | `session.prompt`, `session.steer`, and `session.followUp` accept optional structured `quotes` referencing earlier session messages, projected onto `userSegments` with optional `role` and `messageId` metadata. |
| 2.29 | `artifact.inspect` and `artifact.read` return a published artifact's metadata and its bytes; `channels.setArtifactDelivery` toggles per-channel attachment delivery; `channels.list` entries carry an optional `artifactDelivery` block. `channels.list` channel types add `bindMode`, `credentialsSchema`, `supportsRetry` and `optionalSdkPackage`. `channels.bind` accepts a free-form credential record for channel types registered by an extension — a 2.28 daemon keeps only the built-in `{ botId, secret }` shape. |
| 2.30 | `settings.get` / `settings.write` support the global `artifactRetentionDays` policy; older daemons ignore this field. `artifact.read` returns `invalid_params` for a directory in the owning session (use `artifact.inspect` for its entries); unavailable or out-of-scope snapshots still return `not_found`. |
| 2.31 | Per-directory configuration grants on associated directories: `workspace.associations.get` / `.set` / `.resolve` carry `entries[]` with per-directory `grants` (`agents` / `skills`) beside the existing `roots`. The `associated` scope joins `CatalogScope`; `skills.write` / `skills.delete` create and remove SKILL.md files; `skills.list` gains `editable`, `associatedDirs` and per-entry `associatedDir`; `skills.list` / `skills.content` / `agents.list` / `agents.content` accept `dir` to select one granted root; `agents.write` / `agents.delete` accept `dir` / `previousDir`. A 2.30 daemon ignores the grants and lacks the two new skill methods. |
| 2.32 | optional `anthropicCompatibility` on `customProviders[]` and their models; a 2.31 daemon drops it on `settings.write` |
| 2.33 | `session.exitPlan` leaves plan mode on the user's behalf; `ArtifactSummary.htmlEntry` names a directly renderable HTML entry and `ArtifactInspectResult.localEntryPath` / `.previewRoute` point a local client at the snapshot. A 2.32 daemon answers `unknown_method` for `session.exitPlan`. |
| 3.0 | Major bump, incompatible with 2.x clients. Introduces first-class bots (`bot://`), bot groups (`botGroups.*`), bot templates with `defaultJobs` / `skipDefaultJobs`, proactive onboarding (`bots.onboard`), and `bots.updated` / `botGroups.*` / `bots.status` pushes with `BotsListResult.liveStates`. Adds `workspace.reportOpened`, `PermissionRequestKind = "unattendedWrite"`, `CommandPermissionDenialReason = "unattended_bot"`, `WorkKind = "delegation"`, `botChannels.*` bindings with `BotToolsPolicy.channels`, and `botGroups.send.attachments`. Wire cleanup folded into this baseline: legacy 2.x aliases, capability projections and the `session.detached` push removed; methods use `namespace.action` camelCase names; no-params schemas accept no params; `partialResult` is always an object; workspace associations are entries-only; the skills/agents catalog carries layer refs; legacy API key fields ignored (not folded into `apiKeys`); previously optional wire fields are required; `session.event` payloads are a typed union; error codes `memory_conflict` / `channel_sdk_missing` replace their dotted and WeChat-specific spellings; the envelope is JSON-RPC 2.0 (`jsonrpc`, `result` / `error`, numeric `error.code` with the string code in `error.data.code`), pushes are notifications without `id`, and request ids may be strings or numbers. |

Adding a value to an existing response enum is potentially breaking: older clients
may index exhaustive maps with it. Such values require connection-scoped capability
negotiation with a defined projection, or a major version change. Optional fields
and new methods do not by themselves authorize new enum values on old connections.

Configuration panes default to the main chat's workspace or IM routing key and
show the effective catalog. The top workspace/channel category filters target
choices without switching the open chat. Each category remembers its selected
configuration target when the main chat belongs to the other category.
Source tabs are independent of this target: `global`
reads `$TACO_HOME/skills` or `$TACO_HOME/agents`, `builtin` reads bundled
definitions (including enabled extension skills), and `workspace` reads the
selected execution directory's `.taco` definitions. A granted associated
directory contributes its `.taco/skills` or `.taco/agents` to the `associated`
scope. Skill and Agent list/detail results return the resolved `layer` reference
alongside `editable`. An associated reference includes the granted
`associatedDir`; a workspace reference can be read-only (for example, an
inherited definition). IM Agent layer reads retain the existing rule that there
is no editable workspace Agent layer.
Effective catalogs still include compatible user sources such as `~/.claude`
and `~/.pi` according to runtime precedence; these are not part of the `.taco`
global source tab.

Pass the returned `layer` to `skills.content` or `agents.content` to read the
selected source instead of the current effective winner. For skills, `filePath`
must still match a loaded skill in the selected catalog. Memory follows the same
connection
rule: the current target remains writable; associated workspace memory is read
only and automatically inherited; Taco system memory is read only and available
to an IM chat only after `memory.inheritManagedGlobal`. Its sources are the local
filesystem workspaces currently registered with the daemon, excluding the current
and associated partitions. Closed or unregistered workspaces and IM conversation
partitions are never discovered by scanning memory directories. Context labels
use directory names (disambiguated when needed), without exposing absolute paths.
Topic summaries share a total budget of 100 entries and 32 KiB across all layers,
prioritizing current, associated, then system memory; omitted entries remain
available through `memory.list`. Inherited stores reuse file-signature caches and
revoked sources disappear on the next read. Human-maintained
`MEMORY.md` remains unconditional. Automatic extraction and the memory tool write
only to the current workspace or channel partition.

To fetch a summary's full body, call the model `memory` tool with `action: "read"`
and the shown `memoryLayer`, `sourceId`, and `id`. The equivalent workspace-scoped
RPC is `memory.read`; it returns `{ sourceId, topic }`. `memory.list` also includes
an opaque `sourceId` on each topic. This identity is a stable hash, not a filesystem
path or a grant: the handler resolves the source against the current association
and managed-global opt-in on every call. The same topic id in different layers
is unambiguous because the layer and source are required. Disabled memory,
unrelated or revoked sources, invalid selectors, and unknown topics are refused.
Inherited reads do not widen IM filesystem read roots. Write actions accept no
source selectors and continue to affect only the current target.

The IM memory field is optional in stored policy documents. Missing
`memory.inheritManagedGlobal` resolves to `false`, so existing policy files need
no policy migration. Memory topics, Work records and session history keep their
existing storage shapes. IM topic partitions now use the complete routing key
(`im://channel/peer/chat`) rather than the shared channel scratch path. Old
scratch-keyed topics remain on disk but are not imported automatically: their
ownership cannot be safely assigned to one chat. Local workspace partitions and
human `MEMORY.md` are unchanged. Downgrading to a daemon using scratch-keyed IM
memory does not expose newly route-partitioned topics. Under protocol 3.0,
layered Memory responses are always enabled (the 2.x `memoryLayers` capability
flag was removed).

Work execution references and answer receipts are internal persistence contracts;
the wire version and `sessionFormatVersion` do not substitute for their validation.
New daemons read legacy Work records without operation references, but cannot
precisely cancel those runs by guessing a session's current operation. Rolling back
to a daemon predating waiting is not supported against the upgraded Work directory;
restore a matching data backup when rolling back. No session-history format bump
is required for application-owned values in the existing session format.

Waiting questions expire after seven days using an independent persisted deadline;
startup and periodic maintenance apply the same transition to interrupted. Answer
submissions persist their payload identity and operation id before admission, so
the same answer can be retried after response loss or restart. Different answers
for an already accepted question return `invalid_state`.

`work.cancel` takes `{workId, attemptId}` and never aborts an unrelated session
turn. It returns `accepted`, `not_found`, `not_running`, `attempt_mismatch`, or
`unsupported`, plus `newlyRequested`. Execution ends through the normal settle
path; a waiting question can be cancelled without a live operation. `work.delete`
takes `{workId}` and returns `deleted`, `not_found`, or `running`. Only terminal
records are deletable. Its tombstone blocks reads, writes and source recreation
before in-flight sends are drained and result files removed. Compact tombstones
are retained for source deduplication; deleting Work does not undo platform sends.

Precise controls require an owned harness operation. Legacy records, external
executors without an operation reference, and scheduled prompts merged into a
shared follow-up queue report `unsupported` instead of aborting the session's
current turn. An open operation from a previous process retains durable cancel
intent; the unified session attach recovery applies it before driving. Work
reconciliation itself never starts a recovery driver.

### Work delivery identity and notification replay

Durable IM notices capture an opaque channel binding generation when the Work is
launched. Credential refresh for the same known account and normal reconnects
preserve that generation; account replacement or clearing credentials changes it.
Each chunk validates the frozen generation inside the channel send queue against
the actual client used to send. Neither settlement nor manual retry adopts the
current channel account. `binding_changed` and `binding_unverified` are existing
`permanentFailure` delivery results: the execution result remains readable. Old
Work records without a binding are never upgraded by guessing the current account.
Channels without identity support can still handle ordinary chat, but cannot send
tracked durable notices. These are internal optional fields; no wire version or
status vocabulary changes are required. Older daemons do not enforce this identity
check, so downgrade against the new Work directory is not supported.

Parent-model awareness is tracked separately from platform delivery. A persisted,
attempt-scoped notice claim prevents simultaneous completion and attach replay
from prompting twice. Tracked notices retry when the parent is idle, rather than
entering its shared follow-up queue. The notice's streamed reply is suppressed on
IM even after the template fallback has been sent. A claim left ambiguous by a
crash or failed claim completion is not replayed automatically; this is at-most-once model notification, with
the result retained in Work. Truly legacy pending notices with no associated Work
keep their original fallback, while unreadable tracked snapshots fail closed.

Platform delivery remains at-least-once: if a platform accepts a chunk before the
daemon persists its confirmation, that chunk may be resent after restart. The
SDKs currently offer no idempotency token for these sends. Already accepted
messages cannot be recalled by deleting a Work or changing accounts.

After a successful initialize, every other RPC is accepted. `initialize` is idempotent
and outside `commandRecords` dedup. In-process self-RPC callers (e.g. the memory tool)
are not gated.

### Interrupt and send queued messages

Offer `session.interruptAndSendQueued` only if it is listed in
`initialize.result.serverCapabilities.methods`. Send the session target and the
confirmed `steer` entry IDs in `entryIds`. The sidecar cancels the running reply
only if at least one of those entries is still queued. The replacement run
admits the remaining selected entries in inbox order, with their original
message content and IDs; it does not drain `followUp` or `nextRun`.
`{ "started": false }` means no replacement run was admitted.

The interrupted prompt returns `aborted` with
`data.reason: "queued_steer_interrupt"`. An `operation_abort` event with
`queuePreserved: true` does not clear the queue; `queue_update` remains
its authoritative state.

### Recommended client entry point

`@taco-ai/shared`'s `TacoClient.handshake()` sends `initialize`, validates the
returned protocol, and returns the typed `InitializeResult` — that is the
recommended single-call readiness check for any client that is going to call RPCs.

---

## RPC Methods

All method names are listed below, grouped by namespace. Client routing scope
comes from each `rpcContract` row, not from its namespace: workspace-scoped
calls carry a routing key, while process-scoped calls do not. The server's
`ensureWorkspace` flag separately decides whether to resolve a runtime before
calling the handler. `workspace.ensure`, `workspace.dispose`,
`workspace.cleanupPreview` and `workspace.cleanup` carry `cwd`;
`workspace.associations.resolve` carries `workspace`, but none needs a runtime
resolved up front.

Request shapes live in `schemas/<domain>.ts`; params types derive from them.
The server validates before workspace resolution and handler execution. Schema
failures return `invalid_params` with `data.issues`; handlers retain semantic
checks. `initialize` delegates to its negotiation handler, and config patch
bodies remain open. Result and push payloads have no runtime schema validation.

Tauri commands/events and the daemon control socket are separate contracts.
Desktop-only settings are merged locally after the RPC response; they are not
fields of `settings.get` or `settings.write`.

<!-- RPC_TABLE_START -->
| Method | Namespace |
|--------|----------|
| `agents.content` | agents.* |
| `agents.delete` | agents.* |
| `agents.installRuntime` | agents.* |
| `agents.list` | agents.* |
| `agents.runtimeStatus` | agents.* |
| `agents.write` | agents.* |
| `artifact.inspect` | artifact.* |
| `artifact.read` | artifact.* |
| `attachment.stage` | attachment.* |
| `botChannels.deleteBinding` | botChannels.* |
| `botChannels.listBindings` | botChannels.* |
| `botChannels.setBinding` | botChannels.* |
| `botGroups.abort` | botGroups.* |
| `botGroups.create` | botGroups.* |
| `botGroups.delete` | botGroups.* |
| `botGroups.get` | botGroups.* |
| `botGroups.history` | botGroups.* |
| `botGroups.list` | botGroups.* |
| `botGroups.send` | botGroups.* |
| `botGroups.update` | botGroups.* |
| `bots.create` | bots.* |
| `bots.delete` | bots.* |
| `bots.get` | bots.* |
| `bots.list` | bots.* |
| `bots.onboard` | bots.* |
| `bots.update` | bots.* |
| `botTemplates.delete` | botTemplates.* |
| `botTemplates.importDir` | botTemplates.* |
| `botTemplates.list` | botTemplates.* |
| `botTemplates.saveFromBot` | botTemplates.* |
| `channels.bind` | channels.* |
| `channels.create` | channels.* |
| `channels.installSdk` | channels.* |
| `channels.list` | channels.* |
| `channels.listConversations` | channels.* |
| `channels.retry` | channels.* |
| `channels.setArtifactDelivery` | channels.* |
| `channels.submitVerifyCode` | channels.* |
| `channels.unbind` | channels.* |
| `checkpoints.list` | checkpoints.* |
| `checkpoints.restore` | checkpoints.* |
| `commandPermission.resolve` | commandPermission.* |
| `config.patch` | config.* |
| `extensions.configGet` | extensions.* |
| `extensions.configUpdate` | extensions.* |
| `extensions.status` | extensions.* |
| `git.init` | git.* |
| `git.inspect` | git.* |
| `imPolicy.clearChatOverride` | imPolicy.* |
| `imPolicy.get` | imPolicy.* |
| `imPolicy.setChannelDefault` | imPolicy.* |
| `imPolicy.setChatOverride` | imPolicy.* |
| `initialize` | initialize.* |
| `jobs.create` | jobs.* |
| `jobs.delete` | jobs.* |
| `jobs.get` | jobs.* |
| `jobs.history` | jobs.* |
| `jobs.list` | jobs.* |
| `jobs.runNow` | jobs.* |
| `jobs.update` | jobs.* |
| `mcp.createConfig` | mcp.* |
| `mcp.deleteConfig` | mcp.* |
| `mcp.getConfig` | mcp.* |
| `mcp.listServers` | mcp.* |
| `mcp.updateConfig` | mcp.* |
| `memory.deleteTopic` | memory.* |
| `memory.dreamApply` | memory.* |
| `memory.dreamDiscard` | memory.* |
| `memory.dreamRun` | memory.* |
| `memory.dreamUndo` | memory.* |
| `memory.list` | memory.* |
| `memory.read` | memory.* |
| `memory.restoreTopic` | memory.* |
| `memory.upsert` | memory.* |
| `memory.write` | memory.* |
| `providers.list` | providers.* |
| `providers.listModels` | providers.* |
| `providers.revealKey` | providers.* |
| `providers.testConnection` | providers.* |
| `session.abort` | session.* |
| `session.attach` | session.* |
| `session.cancelQueued` | session.* |
| `session.compact` | session.* |
| `session.contextInfo` | session.* |
| `session.create` | session.* |
| `session.delete` | session.* |
| `session.detach` | session.* |
| `session.events.get` | session.* |
| `session.exitPlan` | session.* |
| `session.followUp` | session.* |
| `session.fork` | session.* |
| `session.history` | session.* |
| `session.interruptAndSendQueued` | session.* |
| `session.list` | session.* |
| `session.listModels` | session.* |
| `session.planState.get` | session.* |
| `session.prompt` | session.* |
| `session.rename` | session.* |
| `session.setModel` | session.* |
| `session.setThinkingLevel` | session.* |
| `session.snapshot.get` | session.* |
| `session.steer` | session.* |
| `session.submitAnswers` | session.* |
| `session.taskHistory.get` | session.* |
| `session.tasks.get` | session.* |
| `settings.get` | settings.* |
| `settings.write` | settings.* |
| `skills.content` | skills.* |
| `skills.delete` | skills.* |
| `skills.list` | skills.* |
| `skills.write` | skills.* |
| `subagent.abort` | subagent.* |
| `tools.list` | tools.* |
| `work.cancel` | work.* |
| `work.delete` | work.* |
| `work.get` | work.* |
| `work.list` | work.* |
| `work.queueCancel` | work.* |
| `work.retryDelivery` | work.* |
| `workspace.associations.get` | workspace.* |
| `workspace.associations.resolve` | workspace.* |
| `workspace.associations.set` | workspace.* |
| `workspace.cleanup` | workspace.* |
| `workspace.cleanupPreview` | workspace.* |
| `workspace.dispose` | workspace.* |
| `workspace.ensure` | workspace.* |
| `workspace.list` | workspace.* |
| `workspace.reportOpened` | workspace.* |
| `worktree.cleanup` | worktree.* |
| `worktree.create` | worktree.* |
| `worktree.list` | worktree.* |
| `worktree.remove` | worktree.* |
<!-- RPC_TABLE_END -->

### Error Codes

JSON-RPC requires `error.code` to be a number. The standard range is used
where it fits (`-32700` parse error, `-32600` invalid request, `-32601`
method not found, `-32602` invalid params, `-32603` internal error); taco's
semantic codes occupy `-32001`..`-32014`, and `-32000` is the fallback for an
ad-hoc code with no slot. The stable string form travels in `error.data.code`,
next to the method-specific payload, so clients branch on the string and
never on the number. `code` is reserved in `error.data`: the wire merge
overwrites a payload field of that name. The mapping is exported as `JsonRpcErrorCodes` and
`jsonRpcErrorCode()` from `@taco-ai/protocol`.

New codes may be added in minor versions; renaming or removal is a
major-version bump. Clients should map unknown codes to a generic "internal
error" rather than assert equality against any of the constants below. The
string table is exported as `ErrorCodes`.

| Code | When |
|------|------|
| `parse_error` | The inbound line was not valid JSON. |
| `invalid_request` | The frame was JSON but not a JSON-RPC 2.0 request (missing `jsonrpc` / `method`). |
| `invalid_params` | Caller-supplied params failed type/schema validation. `data.issues` (when present) carries `path: string[]` and `message` per failure. |
| `invalid_state` | Server state doesn't permit the requested operation (e.g. a `channels.*` call when channels are not bound). |
| `incompatible_protocol` | `initialize` handshake failed — client protocol version not compatible with the running sidecar. |
| `invalid_value` | A field was set but unusable (malformed env var, unsupported schema, etc.). |
| `not_found` | Resource not found (session, workspace, skill, …). |
| `id_conflict` | `memory.upsert` id conflict (target exists for `add`, missing for `replace`). |
| `memory_conflict` | `memory.write` lost the baseHash race — client must re-read and retry. `data` carries the current content and hash. |
| `snapshot_unstable` | Session snapshot was concurrently mutated mid-read. |
| `checkpoint_restore_failed` | `checkpoints.restore` failed (file changed under us, …). |
| `channel_sdk_missing` | A channel's optional runtime SDK is not installed on this host. `data.channel` / `data.package` name it. |
| `not_initialized` | RPC called before `initialize` completed. |
| `unknown_method` | Method name not in the sidecar's registry (capabilities handshake advertises the supported set). |
| `session_busy` | Another turn is already active for the same `(workspace, session)`. |
| `command_id_conflict` | `commandId` reuse with mismatched params. |
| `aborted` | The turn was stopped before it finished (`session.abort`, or a stop from another client). A normal outcome, not a fault. |
| `queue_recovery_required` | An accepted Work operation could not persist its running state. The caller must inspect that operation instead of rolling it back. |
| `internal` | Catch-all server error. `data` may carry a redacted message — never raw stack traces. |

---

## Push Frames

The server pushes frames asynchronously.  Clients should route by `method`.

| Method | When |
|--------|------|
| `session.attached` | When a session is attached. |
| `session.event` | Generic session events (message deltas, lifecycle, queue, usage). `event` is the typed harness payload union. Clients ignore an unrecognized `event.type`. |
| `session.error` | A session-level error occurred. |
| `session.tool_call_start` | Tool call initiated. |
| `session.tool_call_update` | Tool call producing partial/incremental output. |
| `session.tool_call_end` | Tool call completed (success or error). |
| `subagent.spawned` | A sub-agent was spawned by the harness. |
| `session.compaction_started` | Compaction entered. Auto-compaction emits this only once the harness has admitted the compact — losing the admission race emits nothing. |
| `session.compaction_finished` | Compaction completed. Emitted only when a matching `session.compaction_started` was sent, so the two are always pairable. |
| `tasks.updated` | Task list changed. |
| `plan.state.updated` | Plan mode state changed. |

<!-- PUSH_TABLE_START -->
| Push method | Constant |
|-------------|----------|
| `session.attached` | Attached |
| `session.event` | Event |
| `session.tool_call_start` | ToolCallStart |
| `session.tool_call_update` | ToolCallUpdate |
| `session.tool_call_end` | ToolCallEnd |
| `command_permission.requested` | CommandPermissionRequested |
| `command_permission.resolved` | CommandPermissionResolved |
| `subagent.spawned` | SubagentSpawned |
| `subagent.started` | SubagentStarted |
| `subagent.settled` | SubagentSettled |
| `session.error` | Error |
| `session.compaction_started` | CompactionStarted |
| `session.compaction_finished` | CompactionFinished |
| `tasks.updated` | TasksUpdated |
| `plan.state.updated` | PlanStateUpdated |
| `models.changed` | ModelsChanged |
| `memory.changed` | MemoryChanged |
| `session.deleted` | SessionDeleted |
| `session.renamed` | SessionRenamed |
| `channels.status_changed` | ChannelStatusChanged |
| `channels.conversations_changed` | ConversationsChanged |
| `im.tools_enabled` | ImToolsEnabled |
| `im.policy_changed` | ImPolicyChanged |
| `im.workspaces_invalidated` | ImWorkspacesInvalidated |
| `workspace.associations_changed` | WorkspaceAssociationsChanged |
| `work.changed` | WorkChanged |
| `bots.updated` | BotsUpdated |
| `bots.status` | BotStatus |
| `botChannels.updated` | BotChannelBindingsUpdated |
| `botGroups.updated` | BotGroupUpdated |
| `botGroups.message` | BotGroupMessage |
| `botGroups.memberStatus` | BotGroupMemberStatus |
| `worktree.changed` | WorktreeChanged |
| `worktree.handoff` | WorktreeHandoff |
<!-- PUSH_TABLE_END -->

**Push routing note**: `session.tool_call_*` frames correlate by `toolCallId` in `params` — use it to merge incremental updates. Session-scoped push frames should be accumulated by `workspace` + `session`.

A few frames have no session dimension at all. `models.changed`,
`channels.conversations_changed`, `im.policy_changed` and `work.changed` are
process-level refresh signals: they carry an empty or near-empty `params` and
the client re-pulls the corresponding list. `work.changed` additionally has no
workspace (`workspace` is `"*"`) and never enters a session's replay log.
`worktree.changed` is also process-level: `workspace` is `"*"`, with no session
or sequence. Its params are `{ projectRoot: string, path: string,
kind: "created" | "removed" }`; clients invalidate Git and worktree queries
instead of applying inventory deltas. It never enters session replay.

### Session Event Replay (tombstone & capacity)

Per-(workspace, session) push frames carry a `seq` field for gap detection
and replay recovery. This is a process-local best-effort log; the on-disk
`sessions/<workspace>/<sessionId>.jsonl` remains the authoritative history.

**Stream identity.** Each `(workspace, session)` pair has its own monotonic
`seq` counter starting at `1`. The counter never reuses a value, even across
session delete/recreate cycles.

**Replay window.** The sidecar keeps an in-memory ring of the most recent
events per stream (`capacity = 512`). When the ring fills, the oldest event
is evicted and `firstSeq` advances. Events older than the current `firstSeq`
are **unrecoverable through push replay** — clients that fall that far behind
must reset their cursor and reload.

**`session.deleted` tombstone.** The terminal `session.deleted` push frame
is appended at `seq = N + 1` (one past the last live frame) and the stream
is cleared after `TOMBSTONE_TTL_MS = 60_000` ms. A client reconnecting within
60s receives the tombstone frame and can surface "session was deleted" before
the stream disappears.

`session.delete` cascades: it tears down the whole session tree, so a single
call emits one `session.deleted` per session id removed — the target plus every
subagent descendant. Each frame carries its own stream's `seq`, so a client must
treat them as independent tombstones rather than a single notification.

**`session.events.get { afterSeq }` semantics.** The handler returns:

```typescript
interface SessionEventReplay {
    events: ServerPush[];        // events with seq > afterSeq
    firstSeq: number;            // current ring's first seq (1 if stream empty)
    lastSeq: number;             // highest seq currently buffered (0 if stream empty)
    resetRequired: boolean;      // true when afterSeq < firstSeq - 1 or afterSeq > lastSeq
}
```

- `resetRequired: false`, `events` non-empty → apply incrementally.
- `resetRequired: false`, `events` empty → already up to date.
- `resetRequired: true` → ring no longer covers the requested range (cursor
  predates `firstSeq - 1`, or cursor exceeds `lastSeq` after a stream reset /
  missing tail); reset state and reload from a fresh snapshot (or, for deletes,
  treat as fresh session).

**`session.snapshot.get` recovery.** A snapshot returns history, main-session
task/plan state, and `snapshotSeq`. When `runtime` is present it replaces all
client runtime state: `operation` (explicitly `null` when idle), optional
`partialMessage`, `tools`, `queues`, `pendingCommandPermissions`,
`inFlightAgentToolCallIds`, `settledBackgroundSubSessionIds`, and
`pendingAskUserToolCallIds`. All arrays are required and an empty array clears
stale state. Replay only frames whose sequence is greater than `snapshotSeq`.

The runtime is projected from a short-lived harness lane watch, copied before
related asynchronous reads. History retains entries before compaction, and
pending questions are derived from the full raw history. Its partial assistant
message retains the source
`timestamp`, so later streaming deltas continue the same message. Operation
`status` is the harness value (including `open` during active work); `kind`
identifies runs, compaction and navigation. Tools include running output
checkpoints and staged settled results. Queue entries preserve their entry ids.
Approvals include requests displayed on the root session for child tools.
Pending question ids cover both `askUser` and `planExit` and clear after later
user input, including hidden answer submissions.

Reading a snapshot is passive. It includes runtime state only for a session
already attached in the daemon; it never attaches a session or resumes an open
operation. Explicit `session.attach` remains the execution-recovery trigger and
must be accompanied by a later snapshot install so display recovery and
execution recovery stay separate.

The server retries concurrent changes up to three times and returns
`snapshot_unstable` if no consistent watermark is available; clients should
retry recovery with backoff. Every temporary watch is unsubscribed. Unattached
subagents remain history-only without `runtime`, avoiding main-session tool
attachment; already attached children expose their source runtime. Older
servers may omit `runtime`, so clients must retain the history fallback.

**Not a wire guarantee.** This log is best-effort. Sequenced frames are
additionally buffered to a per-stream disk tail
(`$TACO_HOME/push-log/<sessionId>-<workspaceHash>.jsonl`, bounded and compacted
to the same 512-frame window); after a sidecar restart the ring is re-seeded
from that tail when a client attaches to or queries the session (`hydrate`), so
seq numbering continues across restarts instead of resetting to 1.

Caveats, all of which degrade to the `resetRequired` snapshot path rather than
to wrong data:

- The tail is flushed on a short timer and not fsynced. A graceful shutdown
  drains it; a crash can lose the last flush window or tear the final line.
- Events evicted from both the ring and the tail stay unrecoverable through
  push replay — `sessions/<workspace>/<sessionId>.jsonl` remains authoritative.
- Exactly one replay ring may extend a given stream's tail (seqs are numbered
  per ring). If the same session is opened over two connections, the second
  one's frames are not persisted and it falls back to snapshot recovery.

Clients must always consult `resetRequired` before applying events.

---

## Resolved Quirks (pre-1.0)

The following entries describe issues that were fixed before the v0.1.0
open-source release. Kept here as an audit trail of what changed in the
months leading up to the release.

### ~~`workspace.ensure` / `workspace.dispose` ignore `cwd` parameter~~ [fixed]

The protocol contract declares `routeParam: "cwd"` for both methods; the
client and dispatcher read that declaration to route `params.cwd`. Runtime
construction is a separate registration choice. Coverage lives in
`packages/shared/tests/typedRpc.test.ts` and
`packages/sidecar/tests/server/server.methods.test.ts`.

### ~~`memory.*` methods are declared but not implemented~~ [fixed]

Implemented in `packages/sidecar/src/server/handlers/memory.ts` (handlers
`memory.list`, `memory.write`, `memory.deleteTopic`, `memory.upsert`).
Tests: `tests/server/handlers/memory.test.ts`.

### Config precedence advertised wrongly

The current precedence is **CLI args > `taco.json` > `process.env`** (env
only feeds in via the `TACO_*` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`
set documented in `Configuration File` below). `sidecar/config/config.ts`
is the authoritative source.

## Known Quirks

### `mcp.*` config changes apply to newly built workspaces

`mcp.listServers` reads `mcpServers` from `taco.json` on every call (so
its output reflects the latest on-disk state). The `mcp.createConfig` /
`mcp.updateConfig` / `mcp.deleteConfig` writes reload the server set in
place and report `requiresRestart: false`, but the reload reaches only
workspaces built after the write; an already-built workspace keeps the
toolset it leased at build time. MCP servers connect lazily, on the
workspace's first attach or `tools.list`, not when the workspace is built.

The desktop MCP settings UI still restarts the sidecar after a save so
the edit reaches every open workspace at once. Its "Apply & restart"
button does the same for batched edits; either way, every open workspace
and any in-flight turn inside them is aborted, which the button's tooltip
tells the user.

`mcp.listServers` skips servers with `enabled === false` and returns
`status: "skipped"` for them (without spawning the stdio child / opening
the HTTP connection). Pass `forceProbe: true` in the params to override
the skip and actually probe a disabled server — useful for the UI's
"refresh status" button when the user toggles a server back on. The
runtime candidate construction in `discoverMcpTools` also filters by
`enabled`, which is what makes the flag actually take effect at runtime.

MCP tool execution is not gated by the command-permission broker —
configuring a server is implicit authorization for every tool it exposes.

### `channels.listConversations` metadata is optional

Each entry always carries the IM route, session id and router `lastUsedAt`.
Sidecars that can read the routed transcript also return its optional `name`
and ISO `updatedAt`. Clients fall back to `chatId` and `lastUsedAt` when those
fields are absent.
Deleting an IM session also removes its route and emits
`channels.conversations_changed`; writing an IM session title emits the same
invalidation so a newly created row can replace its chatId fallback in place.

### `channels.bind` may fail with `channel_sdk_missing`

Some channels depend on an `optionalDependencies` SDK so installs
without it still succeed. `channels.list` advertises the channel type
regardless of whether the SDK is installed, but `channels.bind` fails
with the coded error `channel_sdk_missing` until the user installs
the corresponding package. `data.channel` and `data.package` name it.
The `mock` channel used in tests does not have this constraint.

---

## CLI Flags

```
taco-sidecar [--default-model <model>] [--default-provider <provider>]
             [--sessions-root <path>]
             [--system-prompt <text>] [--thinking-level <level>]
             [--anthropic-api-key <key>] [--openai-api-key <key>]
```

| Flag | Default |
|------|---------|
| `--default-model` | none |
| `--default-provider` | none |
| `--sessions-root` | `~/.taco/sessions` |
| `--system-prompt` | none |
| `--thinking-level` | `off` (harness default when unset) |
| `--anthropic-api-key` | process.env |
| `--openai-api-key` | process.env |

---

## Configuration File

### Path

`$TACO_HOME/taco.json` (default `~/.taco/taco.json`). `$TACO_HOME` itself
falls back to `$HOME/.taco` when unset. The `taco.json` shape is shared
verbatim across the desktop and sidecar via `@taco-ai/protocol`
(`TacoGlobalConfigShape` in `protocol/src/config.ts`); the on-disk
schema is the source of truth.

### Other on-disk locations

| Path | Owner | Description |
|------|-------|-------------|
| `$TACO_HOME/sessions/--<cwd-slug>--/<timestamp>_<sessionId>.jsonl` | sidecar | Local session transcript (`sessionsRoot` field). Files are grouped in a slug directory per workspace cwd (`/` `\` `:` → `-`, wrapped in `--…--`), named `<timestamp>_<encodedSessionId>.jsonl`. |
| `$TACO_HOME/sessions/im/<channelId>/` | sidecar | Per-channel IM sessions root (transcripts live under its own `--<cwd-slug>--/` subdirectories; only created when a channel is configured). |
| `$TACO_HOME/sessions/bots/<botId>/` | sidecar | Per-bot sessions root (transcripts live under slug subdirectories inside). |
| `$TACO_HOME/sessions/<sid>/tasks/` | sidecar | Per-session task store; a sibling of the transcript slug directories under `sessionsRoot`, not inside them. |
| `$TACO_HOME/channels/<channelId>.json` | channel SDK | Channel credentials. Permission `0600`. Not in `taco.json`. |
| `$TACO_HOME/checkpoints/<workspaceHash>/` | sidecar | Turn-scoped file snapshots. `index.json` + content-addressed `blobs/<sha256>`. |
| `$TACO_HOME/im-workspace-policies/<channelId>.json` | sidecar | Per-channel IM workspace policy (`imPolicy.*` admin surface). Survives unbind/rebind. |
| `$TACO_HOME/workspace/` | desktop | Default workspace cwd when the desktop has none (`default_workspace_dir` Tauri command). |
| `$TACO_HOME/desktop.json` | desktop | Client-only settings (onboarding status, etc.). Sidecar does not read this. |

See `packages/sidecar/src/config/config.ts` for the full schema and
[Configuration Guide §2](03-config.md#2-storage-locations) for the complete
on-disk storage table (including bots, bot groups, Work, memory and vendor).

---

## Stability

New fields may be added to push frame `params` objects in any minor version.  Removing or renaming fields constitutes a major version bump.  New RPC methods may be added in minor versions.  Existing method names and parameter shapes are stable.

---

## Maintenance

This document is generated from source.  Run `pnpm sidecar:docs` to regenerate the RPC/push method tables.  Hand-written sections (this overview, quirks, CLI flags) are preserved by `@manual` markers in the source.

## Workspace removal and cleanup

`workspace.dispose({ cwd })` releases the runtime while retaining files. The desktop separately removes filesystem workspaces from its persisted opened list. An explicitly emptied list stays empty on restart. Reopening the folder restores its retained chat history.

`workspace.cleanupPreview({ cwd })` and `workspace.cleanup({ cwd })` share a server-derived cleanup plan. Both return `{ removed, skipped, failed }`: preview lists proposed paths under `removed`; execution lists completed removals. `skipped` entries contain a path and retention reason; `failed` entries contain a path and error. Clients must show the preview and require explicit confirmation before cleanup. Running sessions or queued work block cleanup. Partial failures retain the dialog for a fresh preview and retry.

Local cleanup targets Taco-owned session history, descendant session data, attachments, staging, memory, checkpoints and workspace association records. Project/source folders and associated folders are retained. Work history/results, completed queue records, inbox logs and scheduled-job definitions are retained and listed in the preview. Enabled scheduled jobs can create future sessions. IM cleanup selects the exact routed session tree and its owned per-chat execution directory; channel-shared and custom execution directories are retained. Removing one conversation never removes another conversation's transcript or the channel configuration.

Temporarily hiding an IM conversation is a desktop preference, preserving routing and history. The hide baseline stores the session ID and inbound `lastUsedAt`. Inbound batches record activity at admission before enqueue; route revalidation itself does not record activity. Reused-route activity refreshes are coalesced in fixed 100 ms windows, so continuous traffic cannot postpone a refresh indefinitely. `channels.conversations_changed` restores the row as unread without changing the selected page. Renames, metadata reads and refreshes do not restore hidden rows. Permanent cleanup removes the route; subsequent inbound traffic creates a fresh session.

## Local Git and worktree discovery (2.20)

`git.inspect`, `git.init` and `worktree.list` carry `{ workspace }` and route by
that local absolute directory, without constructing a WorkspaceRuntime. IM
routing keys are rejected. All subprocess calls use argument arrays, a shared
10-second request deadline, a 5-second command limit and an environment cleared
of ambient `GIT_*` overrides. `core.fsmonitor` is disabled, including inherited
configuration passed to child Git processes, so automatic polling cannot invoke
a repository-provided fsmonitor script. Invalid Git metadata is an error and
never enables initialization.

- `git.inspect` returns `{ status: "missing" }`, `{ status: "not_repository" }`,
  or `{ status: "repository", repository, changes }`. Missing directories,
  permission failures and Git command failures are errors, not empty status.
- `repository` distinguishes checkout root, per-checkout Git directory and
  canonical shared Git directory. Branch is nullable for detached HEAD; HEAD
  is nullable before the first commit. Bare repositories have no checkout root.
- `changes` contains staged, unstaged and untracked files, with paths relative
  to the requested workspace subtree. Deletions and renames retain their status;
  NUL-delimited Git output preserves whitespace and Unicode filenames.
- `worktree.list` returns the actual Git inventory, including detached, bare,
  locked and prunable entries. It is independent of `workspace.list`, which
  enumerates loaded Taco runtimes. Since 2.22, entries may include an additive
  `managed?: boolean` field; omitted values do not establish Taco ownership.
- `git.init` is a mutating command with existing `commandId` deduplication.
  The desktop invokes it only after the user clicks **Create Git repository**.
  An existing parent checkout is returned instead of creating a nested repo.
  Initialization does not stage files, create commits, fetch or configure identity.

Git discovery is a core read service. The optional `@taco/builtin-git-context`
plugin controls model context injection; disabling it does not disable desktop
branch/status display or repository discovery. A worktree plugin may control
agent tools and guidance while using this shared service.

### Worktree management (2.22)

- `worktree.create` takes `{ workspace, name, base? }`, where `base` is `"head"`
  or `"default"`. It returns `{ path, branch, headOid, managed: true }`, with a
  nullable `headOid`.
- `worktree.remove` takes `{ workspace, path, forgetMissing? }` and returns
  `{ path, branch, removed: true }`, with a nullable `branch`. It accepts no
  force or branch-deletion option.
- Both methods route by the required workspace. Their exported `*Params`
  types are derived from the same schemas used by the RPC contract.
- After creation or removal, `worktree.changed` identifies the project root,
  affected worktree path and change kind. Desktop handles it before session
  routing and invalidates all `git` and `worktrees` queries for that client,
  including cached inactive queries. Active queries re-fetch immediately;
  other clients' caches are independent. The existing unobtrusive 10-second
  Git refresh remains as a fallback for external filesystem changes.

Worktree resource ownership is resolved once when the runtime is built. A normal
filesystem workspace keeps its existing path identity; a verified linked worktree
uses its main checkout as `projectRoot`. Memory topics belong to that project,
while transcripts, plans and checkpoints remain partitioned by the execution
workspace. Closing a runtime or removing a worktree does not delete shared memory
or transcripts. Removed managed worktrees retain a source record so opening their
history can resolve the original project without recreating the checkout.

Managed worktrees live at `<projectRoot>/.taco/worktrees/<name>` and start on
`worktree/<name>`. The container is locally excluded from Git when needed; tracked
container contents are rejected. `head` uses the selected workspace's current
commit; `default` requires an existing local `origin/HEAD` reference. Creation
never fetches, commits, copies local changes or configures Git identity.

Removal requires both Taco ownership metadata and matching Git metadata identity.
The main checkout, external worktrees, locked trees, local or ignored files, index
flags that hide changes, attached sessions and active or queued Work prevent
removal. Branches are retained. Create, remove and metadata reconciliation share a
per-repository process queue and an inter-process token lock in the Git common
directory (`<commonDir>/.taco-worktree.lock`). Lock publication is atomic; dead owners can be reclaimed, while a live
PID is never displaced just because it is slow. Before each Git command, a durable
command marker is recorded. A sidecar crash or ambiguous Git cancellation retains
the lock: an operator must verify that Git and its filters have stopped before
removing the lock directory. A dead owner without a command marker is reclaimed
automatically. Contention times out after ten seconds. The lock coordinates Taco writers; external Git commands do not acquire it.

Configuration lookup uses worktree `.taco` and root files first, then main-checkout
`.taco` and root files, then user/builtin fallbacks. Skills keep first-match priority;
Agents keep last-match priority. Inherited Agents are readable but cannot be edited
or deleted through the worktree; a local definition may override them. Search roots
are not write grants. File tools and native agents keep the worktree's execution
boundary. Inherited memory reads resolve project ownership without expanding the
associated directory grant, and `memory.changed` refreshes current and inherited
consumers after a successful mutation.

A checkout removal records its intent before invoking Git. If Git removal succeeds
but the final metadata write fails, retrying `worktree.remove` finishes the retained
record; it never interprets an unrelated missing directory as a completed removal.
The record remains usable for history ownership. Released Git administration names
may be reused without conflicting with historical removal records.

Checkout execution validity is checked at runtime entry points, including operations
that implicitly attach a session. Recreating an ordinary directory at a removed
worktree path does not make that history executable. Workspace Agent writes and
checkpoint restores use the same validity boundary; passive history reads remain
available. Directory activity checks include overlapping ancestor grants as well as
descendants, since a task running in the main checkout can reach a nested worktree.

Inherited memory preparation uses the same Git owner resolver as runtime construction,
including Git configuration includes and worktree configuration. Legacy topics are
imported before the first inherited read, even when no local runtime was opened.
Configuration-home aliases remain supported; import storage descendants must not be
symlinks. Permission roots are rechecked after asynchronous preparation, and memory
notifications cannot change the outcome of a committed write.


### Worktree reconciliation and cleanup (2.23)

`worktree.list` exposes `projectRoot` only when the main checkout was verified.
`repository.checkoutRoot` continues to identify the requested checkout, including
a linked worktree; it must not be used to label the main checkout or select a
return directory. Desktop navigation uses the verified project root and disables
bare, prunable and orphaned destinations.

Ordinary inventory reads do not take the mutation lock. When a metadata repair
is needed, reconciliation reacquires the inventory and rechecks the source repository and main
checkout under that lock. A persisted `removing` record is
finalized only when both its checkout and Git administration directory are absent
and Git no longer lists it. Missing or replaced records and unowned checkouts
inside the managed container are reported with `orphaned: true`, without claiming
ownership or deleting files. Records missing from Git are included as prunable
orphan entries. A record whose checkout is gone while its repository identity
still verifies is also marked `stale: true`; `worktree.remove` with `forgetMissing: true` then forgets that
record. This mode cannot delete a live checkout, including one recreated after
the inventory was read. Git admin entries and branches are retained. Invalid metadata fails closed and remains
available for repair.
Passive history can still resolve a missing recorded checkout's verified project;
execution validators reject removed, replaced and unowned checkouts in the managed
container. An explicit create can reuse a missing orphan's name only after its
old checkout and admin directory are gone and its branch name is free.

`worktree.cleanup` takes `{ workspace, maxAgeDays?, maxCount? }` and returns
`{ removed, skipped, failed }`. `removed` contains successful worktree removal
results; `skipped` contains `{ path, reason }`; `failed` contains `{ path, error }`.
The defaults are fourteen days and fifteen retained managed checkouts. Age accepts
integers from 1 to 3650; count accepts integers from 1 to 10000. Among live managed
checkouts, those older than the age limit or outside the newest retained count
are considered. Locked, orphaned, prunable and detached checkouts are retained;
detached commits have no branch that cleanup can promise to preserve.

Each candidate passes through the same per-directory admission gate, attached
session and active Work checks, identity validation and dirty/ignored-file refusal
as explicit removal. A stale selection cannot delete a checkout recreated at the
same path. Persisted removal intents remain retryable even if the caller changes
the thresholds. Failures are reported per candidate and preserve the data needed
for retry. Cleanup retains branches, transcripts, plans outside removed checkouts,
shared memory and checkpoints. It never force-removes local files or deletes Git
branches. Each successful removal emits the existing `worktree.changed` push.

Cleanup runs only when explicitly requested. Startup and inventory access never
run a destructive sweep or scan unrelated repositories. There is no automatic
age/count deletion policy enabled in the background.

### Agent-driven isolation and handoff (2.24)

Before each local main-session prompt, the runtime probes Git and refreshes the
workspace toolset and system prompt together. `worktreeStart` and its guidance
are available only for a non-bare repository with a commit. Missing Git,
repositories without commits, inspection failures, IM sessions, subagents and
filesystem-denied policies do not receive the tool. A later probe removes a
stale tool and its guidance together.

The guidance selects isolation for substantial cross-module, high-risk or
parallel-conflicting writes, and for explicit user requests. Questions,
read-only investigation, small low-risk edits and sessions already in a linked
worktree stay in place. Creation starts from committed content and never
commits, stashes or copies source changes. A task that depends on uncommitted
source changes must not hand off as though those changes were present.

The built-in tool calls the existing managed create service; it is not a public
RPC and never runs `git worktree add` through the model's shell. The server
creates a target session, copies only files committed from the source turn's staging IDs, preserves its
model, thinking level and reply locale, and admits the target workspace against
cleanup before execution. Both an initial prompt on `session.create` and a
`session.prompt` carry the original user text and images. The source workspace and session cwd never change.

`worktree.handoff` carries `sourceWorkspace`, `sourceSessionId`, `workspace`,
`sessionId`, `path` and `branch`. It is process-level. Desktop opens the target
only while that exact source conversation remains selected; a stale notice does
not steal focus. The target session and worktree survive execution failures for
inspection and retry. No background deletion is introduced.
