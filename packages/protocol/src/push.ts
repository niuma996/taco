/**
 * Push event types — PushMethods registry + payload shapes for compaction,
 * tasks, plan state, tool call streaming, subagent spawning. Pulled by
 * session.ts (TasksUpdatedParams/PlanStateUpdatedParams) for snapshot Pick.
 */

import type {
    BotGroupMemberStatusParams,
    BotGroupMessagePushParams,
    BotGroupUpdatedParams,
} from "./botGroups.js";
import type {
    BotChannelBindingsUpdatedParams,
    BotStatusParams,
    BotsUpdatedParams,
} from "./bots.js";
import type { ChannelStatusChangedParams } from "./channels.js";
import type { CommandPermissionDenialReason, CommandPermissionRequest } from "./config.js";
import type { CompactionFailureReason, SessionId, ToolCallId, WorkspaceId } from "./frames.js";
import type { WorktreeChangedParams, WorktreeHandoffParams } from "./git.js";
import type { SessionEventPayload } from "./sessionEvents.js";
import type {
    SubagentSettledPayload,
    SubagentSpawnedPayload,
    SubagentStartedPayload,
} from "./tools.js";
import type { WorkChangedParams } from "./work.js";
import type { WorkspaceAssociationKey } from "./workspace.js";

// Push event payloads

/*
 * `PushMethods` categories — stable wire strings, never renamed or reused.
 * - streaming/lifecycle: `session.event`, `session.tool_call_*`,
 *   `session.attached`/`_error`/`_deleted`,
 *   `session.compaction_started` / `_finished`
 * - workspace-dimension: `models.changed`, `channels.status_changed`,
 *   `channels.conversations_changed`
 * - reverse-request: `command_permission.requested` / `_resolved`, `subagent.spawned`,
 *   invalidate: `tasks.updated`, `plan.state.updated`
 */

/*
 * Rules for new entries: future streaming events (thought, diff, plan-stream,
 * terminal output) MUST become `session.event` subtypes rather than new
 * top-level methods — the registry only grows for the other four categories,
 * which cross the session boundary. These entries are not consolidated and
 * no generic `session.update` umbrella is introduced.
 */

/** Push event method names. The client dispatcher routes by `method`. */
export const PushMethods = {
    Attached: "session.attached",
    Event: "session.event",
    /** Tool call start; carries toolCallId / toolName / args. */
    ToolCallStart: "session.tool_call_start",
    /** Tool call partial update (e.g. bash streaming). */
    ToolCallUpdate: "session.tool_call_update",
    /** Tool call terminal state: isError + result. */
    ToolCallEnd: "session.tool_call_end",
    CommandPermissionRequested: "command_permission.requested",
    /**
     * Emitted whenever a pending request settles — user decision, timeout,
     * turn abort, or session/workspace cleanup. The only signal a client gets
     * for the non-user paths, so pending-approval UI must clear on this.
     */
    CommandPermissionResolved: "command_permission.resolved",
    SubagentSpawned: "subagent.spawned",
    /** An existing child starts a new execution; ownership does not change. */
    SubagentStarted: "subagent.started",
    /**
     * Emitted when a `background: true` subagent reaches a terminal state.
     * Synchronous spawns do not need it: their `tool_call_end` already marks
     * the end of the child's work. A background spawn's `tool_call_end` fires
     * at launch, so this is the only signal that the child actually stopped.
     */
    SubagentSettled: "subagent.settled",
    Error: "session.error",
    /**
     * Emitted when a compaction starts — automatic or via the `session.compact`
     * RPC; both share one code path. Desktop freezes its composer and shows a
     * "compacting" indicator for the duration.
     */
    CompactionStarted: "session.compaction_started",
    /**
     * Emitted when a compaction finishes, on success *and* failure, so a client
     * can always lift its freeze. Includes duration and post-compaction size.
     */
    CompactionFinished: "session.compaction_finished",
    /**
     * Tasks list change notification (emitted after any successful task
     * tool call). Desktop refreshes TaskPanel from this without scanning
     * the message stream.
     */
    TasksUpdated: "tasks.updated",
    /**
     * Plan-mode state change notification (emitted when planEnter /
     * planExit change state). Desktop drives PlanModeIndicator from
     * this rather than scanning message history.
     */
    PlanStateUpdated: "plan.state.updated",
    /**
     * Emitted after `settings.write` changes `apiKeys` or
     * `customProviders`. Desktop re-pulls `providers.list` /
     * `session.listModels` to refresh the Model menu and Provider
     * section without a restart. Workspace-dimensioned (no session).
     */
    ModelsChanged: "models.changed",
    /** Memory topics, archive state, or a consolidation preview changed. */
    MemoryChanged: "memory.changed",
    /**
     * Emitted when a session is deleted via `session.delete`. Desktop
     * removes the session from its local list. Without this push, a
     * second client window or a post-recovery replay cannot learn about
     * deletions.
     */
    SessionDeleted: "session.deleted",
    /**
     * Emitted whenever a session's title actually changes on disk, whatever
     * set it: the LLM title summary (re-derived after each completed run, so
     * it lands well after the `session.prompt` RPC has returned and no
     * in-flight response can carry it), the truncation placeholder, or an
     * explicit `session.rename`. A rename's own caller already knows the
     * name, but a second client window on the same session does not — so the
     * push is unconditional rather than filtered by source. A write that
     * resolves to the name already stored emits nothing. Carries the new name
     * so a client patches its session list in place instead of re-pulling
     * `session.list`.
     */
    SessionRenamed: "session.renamed",
    /**
     * Emitted on every IM channel binding transition (QR shown, scanned,
     * connected, error, ...). Workspace-dimensioned (no session): binding is a
     * config-time operation with no conversation attached. Desktop drives the
     * Channels pane from this instead of polling.
     */
    ChannelStatusChanged: "channels.status_changed",
    /**
     * Invalidate notification: an IM route was created/removed or its session
     * title changed. Desktop re-pulls `channels.listConversations`. It does
     * not fire on lastUsedAt refreshes, so conversation volume cannot turn
     * this into a push-storm. Workspace-dimensioned (no session): a new conversation has
     * no attached session yet. Same invalidate-not-delta pattern as
     * TasksUpdated / PlanStateUpdated.
     */
    ConversationsChanged: "channels.conversations_changed",
    /**
     * Emitted once per IM workspace when local tools (shell / fs) are first
     * enabled for it. Workspace-dimensioned (no session): the notice targets
     * the chat itself, not a conversation turn. The WeChat adapter forwards
     * the text to the peer.
     */
    ImToolsEnabled: "im.tools_enabled",
    /**
     * Emitted after a successful `imPolicy.setChannelDefault` /
     * `imPolicy.setChatOverride` / `imPolicy.clearChatOverride` write.
     * Workspace-dimensioned (no session): policy writes don't attach to a
     * conversation, and the desktop editor needs to refresh on the same
     * tick. Same invalidate-not-delta pattern as ModelsChanged /
     * ConversationsChanged — payload carries only the channelId; the
     * desktop re-pulls `imPolicy.get` to repopulate the form.
     */
    ImPolicyChanged: "im.policy_changed",
    /**
     * Emitted by `invalidateImWorkspaces` immediately BEFORE a policy-change
     * disposes each IM workspace (interrupting any in-flight turn).
     * Workspace-dimensioned (no session): sent once per live workspace on the
     * channel. Unlike `im.policy_changed` this is not a refresh signal — it
     * warns that an in-progress conversation is being cut short. The WeChat
     * adapter broadcasts the interrupt notice to every routed peer.
     */
    ImWorkspacesInvalidated: "im.workspaces_invalidated",
    /**
     * Emitted when a workspace's associated-directory set changes. Workspace-
     * dimensioned (no session): the frame's `workspace` field carries the
     * affected workspace, so a channel-scoped change fans out to every
     * conversation on that channel.
     *
     * Invalidate-not-delta, like ModelsChanged / ImPolicyChanged — the client
     * re-pulls `workspace.resolveAssociations` to repopulate the editor. A
     * change to the set can change what the model may write, so clients that
     * show the current permissions need to learn about it without a poll.
     */
    WorkspaceAssociationsChanged: "workspace.associations_changed",
    /**
     * Emitted when a Work is created or changes state. Process-level (no
     * workspace, no session): a Work outlives the session that started it, and
     * the overview lists them all. Invalidate-not-delta: the payload names the
     * Works that moved and the daemon instance, never an answer. Sent to desktop
     * clients only; it is not forwarded to IM channels.
     */
    WorkChanged: "work.changed",
    /** Emitted when a first-class bot is created, updated, or deleted. */
    BotsUpdated: "bots.updated",
    /**
     * Emitted when a bot's process-wide live state changes across any surface
     * (desktop DM, bot group, scheduled job, delegation, IM binding, peer DM).
     * Emitted only on aggregate state transitions so streaming deltas never cause a push storm.
     */
    BotStatus: "bots.status",
    /** Emitted when an IM channel ↔ bot/group routing binding changes. */
    BotChannelBindingsUpdated: "botChannels.updated",
    /** Emitted when a bot group is created, updated, or deleted. */
    BotGroupUpdated: "botGroups.updated",
    /** Emitted when a new message is persisted to a bot group timeline. */
    BotGroupMessage: "botGroups.message",
    /** Emitted as a bot group member transitions thinking/speaking/idle/error or streams drafts. */
    BotGroupMemberStatus: "botGroups.memberStatus",
    /** Process-level invalidation of Git metadata and worktree inventory. */
    WorktreeChanged: "worktree.changed",
    /** Process-level desktop navigation; the source session remains intact. */
    WorktreeHandoff: "worktree.handoff",
} as const;

/**
 * `session.compaction_started` push params — emitted by the sidecar when a
 * compaction begins. Desktop marks the ContextIndicator "compacting" and
 * disables the composer (in ChatPane) for the duration.
 *
 * The client freeze is a UX affordance, not the safety mechanism: the sidecar
 * itself waits out an in-flight compaction before starting a turn and answers
 * `session_busy` if it never settles, so clients that ignore this frame are
 * still protected (the safety net is `session_busy` — see
 * `sessionTurn.ts:rethrowBusyAsSessionBusy`).
 */
export interface SessionCompactionStartedParams {
    cwd: WorkspaceId;
    sessionId: SessionId;
    /** Estimated tokens before compaction, same heuristic as `session.contextInfo.usedTokens`. */
    tokensBefore: number;
}

/**
 * `session.compaction_finished` push params — emitted on compaction finish
 * (success or failure; `failed=true` means the call threw). Desktop uses
 * this to lift the input freeze and show a toast.
 */
export interface SessionCompactionFinishedParams {
    cwd: WorkspaceId;
    sessionId: SessionId;
    tokensBefore: number;
    /** Summary character count from `CompactionEntry.summary.length`; 0 on failure. */
    summaryChars: number;
    /** Wall-clock duration in ms from `before_started` to `now` (server-side).
     *  Desktop surfaces "compaction took 9s" copy. */
    durationMs: number;
    /** True if a hook provided the summary (our pin-aware hook always does). */
    fromHook?: boolean;
    /**
     * True means the compaction committed no summary entry. That covers a throw
     * (summary call failed, harness busy) *and* the non-throwing cases — a hook
     * that cancelled, or a run that produced no entry. It is derived from the
     * absence of the entry, not from an exception.
     *
     * Emitted on both outcomes, so the client can lift its input freeze
     * unconditionally; only the toast copy branches on this field and `silent`.
     */
    failed: boolean;
    /**
     * True when a non-committed end represents normal control flow (e.g.
     * run-internal declined/aborted, session detach/delete) so clients lift
     * their compacting state without showing a failure toast.
     */
    silent?: boolean;
    /**
     * Machine-readable failure classification — the same enum the
     * `session.compact` RPC returns in `SessionCompactResult.reason`, so both
     * report a failure identically. Present iff `failed` is true and `silent`
     * is not true. Branch on this to pick localized copy.
     */
    reason?: CompactionFailureReason;
    /**
     * Free-text diagnostic detail, English only and not enumerated. Absent on
     * success, and absent for failures with nothing to add beyond `reason`.
     * Show it as supplementary text; never branch on it.
     */
    failureMessage?: string;
}

/**
 * tasks.updated push params — emitted by the sidecar after any successful task
 * tool call. Desktop uses this to refresh TaskPanel in real time.
 */
export interface TaskItem {
    id: string;
    content: string;
    /**
     * Task status. `failed` and `completed` are both terminal — neither
     * counts as active/incomplete. The difference: `failed` is excluded
     * from `completedCount` so the panel's "done" history doesn't
     * over-report.
     */
    status: "pending" | "in_progress" | "completed" | "failed";
    activeForm: string;
}

/** Metadata for one task list — used in the history list (no per-task detail). */
export interface TaskListMeta {
    id: string;
    name: string;
    taskCount: number;
    completedCount: number;
}

export interface TasksUpdatedParams {
    /**
     * The session that originated this push.
     * Workspace attribution is taken from the push frame's `workspace`
     * field; not duplicated here (avoids dual sources of truth).
     */
    sessionId: SessionId;
    /** Currently active list (with outstanding tasks); null means no active list. */
    active: {
        id: string;
        name: string;
        tasks: TaskItem[];
    } | null;
    /** Metadata for completed lists (history archive), newest first. */
    history: TaskListMeta[];
}

/**
 * `plan.state.updated` push params — emitted when planEnter / planExit
 * change state. Desktop's PlanModeIndicator subscribes to this directly
 * instead of scanning message history.
 */
export interface PlanStateUpdatedParams {
    sessionId: SessionId;
    active: boolean;
    currentSlug: string | null;
}

/** `session.tool_call_start` params. */
export interface ToolCallStartParams {
    ts: number;
    /** Stable correlation id — `AssistantMessage.content[].id === ToolResultMessage.toolCallId`. */
    toolCallId: ToolCallId;
    /**
     * Harness tool name. Absent when the event did not name the tool.
     * Clients must not invent one — a placeholder collides with kind mapping.
     */
    toolName?: string;
    args?: unknown;
}

/** `session.tool_call_update` params. */
export interface ToolCallUpdateParams {
    ts: number;
    toolCallId: ToolCallId;
    /**
     * Streaming partial result — pi hands the tool's own `AgentToolResult`
     * through untouched, so this carries the same `{ content, details }` shape
     * as `ToolCallEndParams.result`.
     */
    partialResult?: {
        content?: Array<{ type?: string; text?: string }>;
        details?: unknown;
    };
}

/** `session.tool_call_end` params. */
export interface ToolCallEndParams {
    ts: number;
    toolCallId: ToolCallId;
    /**
     * Harness tool name, repeated on `_end` so a client that missed the
     * matching `_start` (restarted mid-tool) can still render the final row.
     * Present only when the harness named the tool — same rule as
     * {@link ToolCallStartParams.toolName}.
     */
    toolName?: string;
    isError: boolean;
    /** Terminal result (content shape from harness). */
    result?: {
        content?: Array<{ type?: string; text?: string }>;
        details?: unknown;
    };
}

/** `session.attached` params — emitted when a session becomes attached.
 *  Empty by design; the desktop already knows the (workspace, sessionId)
 *  pair from the push frame and pulls state via `session.snapshot.get`. */
export type AttachedParams = Record<string, never>;

/** `session.event` params — generic envelope for the harness events that don't
 *  get their own typed push (non-tool events, message deltas, lifecycle
 *  signals). The desktop router dispatches on `event.type`. */
export interface EventParams {
    event: SessionEventPayload;
}

/** `command_permission.requested` params — the full request shape after
 *  `redactCommandPermissionRequest` scrubs secret-shaped literals (API keys,
 *  bearer tokens) from the command string, plus a channel-facing notice. */
export type CommandPermissionRequestedParams = CommandPermissionRequest & {
    /** Channel-facing notice localized by the connected desktop `uiLocale`, defaulting to English. */
    text?: string;
};

/** `command_permission.resolved` params. */
export interface CommandPermissionResolvedParams {
    requestId: string;
    approved: boolean;
    denialReason?: CommandPermissionDenialReason;
    /** Channel-facing notice localized by the connected desktop `uiLocale`, defaulting to English. */
    text?: string;
}

/** `subagent.spawned` params — runtime emits when a parent session spawns
 *  a sub-session via the `agent` tool. The desktop renders a breadcrumb
 *  linking back to the parent turn. */
export type SubagentSpawnedParams = SubagentSpawnedPayload;
export type SubagentStartedParams = SubagentStartedPayload;

/**
 * `subagent.settled` params — runtime emits when a background subagent
 * reaches a terminal state. `outcome` is what the parent will be told; the
 * result text itself travels as an injected message, not here.
 *
 * Alias, not a separate shape: this used to redeclare the same fields as
 * `SubagentSettledPayload` (tools.ts) with a narrower `outcome` union that
 * silently dropped `"aborted"` — the wire value passed through untyped
 * because `EventEmitter.emit` doesn't check against either interface, so
 * `pnpm typecheck` couldn't catch the mismatch. One definition now.
 */
export type SubagentSettledParams = SubagentSettledPayload;

/** `session.error` params — terminal error frame for a session; the
 *  desktop surfaces a toast and freezes input until the user retries. */
export interface ErrorParams {
    error: string;
}

/** `models.changed` params — invalidate signal after `settings.write`
 *  changes `apiKeys` or `customProviders`. Empty; desktop re-pulls
 *  `providers.list` / `session.listModels` to refresh the menu. */
export type ModelsChangedParams = Record<string, never>;

/** `memory.changed` is an invalidate signal; desktop re-pulls `memory.list`. */
type MemoryChangedParams = Record<string, never>;

/** `session.deleted` params — emitted by `session.delete` and as the
 *  terminal sequenced event in the event-log stream. Empty; the push
 *  frame already carries workspace + sessionId. */
export type SessionDeletedParams = Record<string, never>;

/** `session.renamed` params — carries the new title so the desktop can patch
 *  its session list without a round trip. The push frame already carries
 *  workspace + sessionId, so only the name itself needs to ride along. */
export interface SessionRenamedParams {
    name: string;
}

/** `channels.conversations_changed` params — invalidate signal when
 *  ConversationRouter created a new IM session. Empty; desktop re-pulls
 *  `channels.listConversations`. */
export type ConversationsChangedParams = Record<string, never>;

/** `im.tools_enabled` push params — the notice text a channel should forward. */
export interface ImToolsEnabledParams {
    text: string;
}

/** `im.policy_changed` push params — invalidate signal; desktop re-pulls `imPolicy.get`. */
export interface ImPolicyChangedParams {
    channelId: string;
}

/**
 * `im.workspaces_invalidated` push params — pre-dispose notice for a
 * policy-change that is about to interrupt live conversations. Sent once per
 * IM workspace on the channel; the desktop may warn the operator and the
 * channel adapter may broadcast to peers.
 */
export interface ImWorkspacesInvalidatedParams {
    channelId: string;
    /** Present when at least one live conversation on this channel is being interrupted. */
    interruptedCount?: number;
}

/**
 * `workspace.associations_changed` push params — invalidate signal; the
 * client re-pulls `workspace.resolveAssociations`. The push frame's
 * `workspace` field already carries the affected workspace, so the params
 * only need to say WHICH key changed — a channel-scoped change names the
 * channel, a workspace-scoped change names the workspace.
 */
export interface WorkspaceAssociationsChangedParams {
    /** The storage key whose set changed. */
    key: WorkspaceAssociationKey;
}

/**
 * Per-method params map — single source of truth for the push wire contract.
 * `emitPush(method, ...)` uses `PushParams<typeof method>` to type its
 * `params` argument, so a stray field name or a missing required field
 * surfaces as a typecheck error at the call site.
 */
export interface PushParamsByMethod {
    [PushMethods.Attached]: AttachedParams;
    [PushMethods.Event]: EventParams;
    [PushMethods.ToolCallStart]: ToolCallStartParams;
    [PushMethods.ToolCallUpdate]: ToolCallUpdateParams;
    [PushMethods.ToolCallEnd]: ToolCallEndParams;
    [PushMethods.CommandPermissionRequested]: CommandPermissionRequestedParams;
    [PushMethods.CommandPermissionResolved]: CommandPermissionResolvedParams;
    [PushMethods.SubagentSpawned]: SubagentSpawnedParams;
    [PushMethods.SubagentStarted]: SubagentStartedParams;
    [PushMethods.SubagentSettled]: SubagentSettledParams;
    [PushMethods.Error]: ErrorParams;
    [PushMethods.CompactionStarted]: SessionCompactionStartedParams;
    [PushMethods.CompactionFinished]: SessionCompactionFinishedParams;
    [PushMethods.TasksUpdated]: TasksUpdatedParams;
    [PushMethods.PlanStateUpdated]: PlanStateUpdatedParams;
    [PushMethods.ModelsChanged]: ModelsChangedParams;
    [PushMethods.MemoryChanged]: MemoryChangedParams;
    [PushMethods.SessionDeleted]: SessionDeletedParams;
    [PushMethods.SessionRenamed]: SessionRenamedParams;
    [PushMethods.ChannelStatusChanged]: ChannelStatusChangedParams;
    [PushMethods.ConversationsChanged]: ConversationsChangedParams;
    [PushMethods.ImToolsEnabled]: ImToolsEnabledParams;
    [PushMethods.ImPolicyChanged]: ImPolicyChangedParams;
    [PushMethods.ImWorkspacesInvalidated]: ImWorkspacesInvalidatedParams;
    [PushMethods.WorkspaceAssociationsChanged]: WorkspaceAssociationsChangedParams;
    [PushMethods.WorkChanged]: WorkChangedParams;
    [PushMethods.BotsUpdated]: BotsUpdatedParams;
    [PushMethods.BotStatus]: BotStatusParams;
    [PushMethods.BotChannelBindingsUpdated]: BotChannelBindingsUpdatedParams;
    [PushMethods.BotGroupUpdated]: BotGroupUpdatedParams;
    [PushMethods.BotGroupMessage]: BotGroupMessagePushParams;
    [PushMethods.BotGroupMemberStatus]: BotGroupMemberStatusParams;
    [PushMethods.WorktreeChanged]: WorktreeChangedParams;
    [PushMethods.WorktreeHandoff]: WorktreeHandoffParams;
}

export type PushMethodName = (typeof PushMethods)[keyof typeof PushMethods];

export type PushParams<M extends PushMethodName> = PushParamsByMethod[M];
