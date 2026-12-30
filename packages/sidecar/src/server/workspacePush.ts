import type { EventEmitter } from "node:events";
import {
    IM_CWD_PREFIX,
    type PushMethodName,
    PushMethods,
    type PushParams,
    parseBotCwd,
    parseImCwd,
    type ServerPush,
    type SessionEventPayload,
    type SessionId,
    type SubagentStartedPayload,
    type SupportedLocale,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { viewUserContent } from "../attachments/userMessageView.ts";
import { createLogger } from "../lib/logger.ts";
import type { HarnessEvent } from "../runtime/pi/types.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import type { WorkService } from "../work/workService.ts";
import type { ClientSinkRegistry } from "./clientSinkRegistry.ts";
import { CompactionPushAdapter } from "./compactionPushAdapter.ts";
import { wirePermissionPush } from "./permissionPushAdapter.ts";
import { makePushFrame, normalizeMessageUpdate, toToolCallPush } from "./push.ts";
import type { SessionEventLog } from "./sessionEventLog.ts";
import { StdioTransport } from "./stdioTransport.ts";
import type { Transport } from "./transport.ts";

const log = createLogger("sidecar");

/**
 * What the runtime republishes onto `session.event`: the wire union plus the
 * three tool-call events `toToolCallPush` splits into named pushes. The
 * subagent replay path emits its own `message_*` events, which are wire-shaped
 * without a lane.
 */
type RuntimeSessionEvent =
    | SessionEventPayload
    | Extract<HarnessEvent, { type: "tool_start" | "tool_update" | "tool_end" }>;

interface RuntimePushEvent {
    sessionId: SessionId;
    event: RuntimeSessionEvent;
    error?: unknown;
}

type ImPermissionNotice = "requested" | "approved" | "timeout" | "denied";

/**
 * Command-approval notices sent to IM peers. Keyed by the same desktop
 * `uiLocale` as the tools-enabled notice — the peer has no locale of its own.
 * The `requested` text ends at the session label; the caller appends the id.
 */
const IM_PERMISSION_NOTICES: Readonly<
    Record<ImPermissionNotice, Readonly<Record<SupportedLocale, string>>>
> = {
    requested: {
        en: "This command needs human approval. Open the notification in the Taco desktop app and handle it in this conversation; the command will not run while waiting. Session: ",
        zh: "此命令需要人工审批。请在 Taco 桌面端打开通知，进入此会话处理；等待期间命令不会执行。会话：",
    },
    approved: {
        en: "The command was approved and will continue.",
        zh: "命令已获批准，继续执行。",
    },
    timeout: {
        en: "Command approval timed out; the command was not run. Open this conversation in the desktop app and try again.",
        zh: "命令审批已超时，未执行。请在桌面端打开此会话后重试。",
    },
    denied: {
        en: "Command approval was rejected or cancelled; the command was not run.",
        zh: "命令审批已拒绝或取消，未执行。",
    },
};

function imPermissionNotice(kind: ImPermissionNotice, locale: SupportedLocale | undefined): string {
    return IM_PERMISSION_NOTICES[kind][locale ?? "en"] ?? IM_PERMISSION_NOTICES[kind].en;
}

/** How long a deleted session's tombstone stays in the replay log. */
const TOMBSTONE_TTL_MS = 60_000;

interface WorkspacePushOptions {
    events: SessionEventLog;
    clientSinks: ClientSinkRegistry;
    getTransport(): Transport | undefined;
    getSessionKind(workspace: WorkspaceId, session: SessionId): "main" | "subagent" | undefined;
    work: Pick<WorkService, "ownsInboundReply"> & {
        controller: Pick<WorkService["controller"], "isHoldingReplies">;
    };
    pushChannel(channelId: string, frame: ServerPush): void;
}

type WorkspacePushSource = Pick<EventEmitter, "on"> &
    Pick<
        WorkspaceRuntime,
        "permissionBroker" | "publishCurrentTaskSnapshot" | "publishCurrentPlanSnapshot"
    >;

/** Translates runtime events and delivers sequenced frames to the configured sinks. */
export class WorkspacePush {
    readonly compaction = new CompactionPushAdapter((method, workspace, session, params) =>
        this.emit(method, workspace, session, params),
    );

    constructor(private readonly options: WorkspacePushOptions) {}

    /** Send an already assembled frame to desktop clients only (e.g. work.changed). */
    sendToClients(frame: ServerPush): Promise<void> {
        const transport = this.options.getTransport();
        const sent = (transport ?? new StdioTransport()).send(frame);
        this.options.clientSinks.fanout(frame, transport);
        return sent;
    }

    sessionDeleted(workspace: WorkspaceId, session: SessionId): void {
        // Keep the terminal sequence replayable, then release its stream.
        this.emit(PushMethods.SessionDeleted, workspace, session, {});
        setTimeout(
            () => this.options.events.clearSession(workspace, session),
            TOMBSTONE_TTL_MS,
        ).unref();
    }

    /** Use the runtime's routing key (an IM URL, not its local execution directory). */
    wire(
        ws: WorkspacePushSource,
        workspaceKey: WorkspaceId,
        hooks: {
            work: Parameters<typeof wirePermissionPush>[0]["work"];
            uiLocale(): SupportedLocale | undefined;
            onImSessionRenamed(): void;
            onBotSessionEvent?: (botId: string, sessionId: SessionId, event: unknown) => void;
            onBotSessionError?: (botId: string, sessionId: SessionId, message: string) => void;
            onBotSessionEnded?: (botId: string, sessionId: SessionId) => void;
        },
    ): void {
        const botScope = parseBotCwd(workspaceKey);
        ws.on("session.event", (e: RuntimePushEvent) => {
            if (botScope) {
                hooks.onBotSessionEvent?.(botScope.botId, e.sessionId, e.event);
            }
            // Branch: tool_start / tool_update / tool_end split into named
            // push methods (session.tool_call_*); others stay as a blob in session.event.
            // Named events let the client route directly by method (no per-
            // message type switch).
            const toolPush = toToolCallPush(e.event);
            if (toolPush) {
                this.emit(toolPush.method, workspaceKey, e.sessionId, toolPush.params);
                return;
            }
            // ── compaction status push ──
            // The controller's paired lifecycle signal arrives here: `start`
            // records t0 + tokensBefore, `end` carries the committed summary (or
            // the classified failure) and removes the in-flight record. Desktop
            // unfreezes on the finished frame either way, and shows an error
            // toast only when it carries `failed: true`.
            if (this.compaction.handleSessionEvent(workspaceKey, e.sessionId, e.event)) {
                return; // adapter already emitted CompactionStarted/Finished, skip raw session.event
            }
            if ((e.event as { type?: string }).type === "queue_item_settled") {
                return; // sidecar-internal (consumed by queuedWatch), keep off desktop wire
            }
            // Tool-call and compaction-lifecycle events are consumed above, so
            // what remains is exactly the wire union.
            const evt = e.event as SessionEventPayload;
            // User messages: strip hidden tags (e.g. ask_user_context) before
            // pushing to the UI — the model context is preserved, only the
            // display is hidden. Shallow-copy to avoid mutating the event.
            // If the stripped content is empty, the whole message is dropped
            // to avoid rendering an empty bubble.
            if (evt.type === "queue_update") {
                this.emit(PushMethods.Event, workspaceKey, e.sessionId, {
                    event: {
                        ...evt,
                        queues: evt.queues.flatMap((entry) => {
                            const message = entry.message;
                            if (message?.role !== "user" || message.content === undefined) {
                                return [entry];
                            }
                            const view = viewUserContent(message.content);
                            if (view.empty) return [];
                            return [
                                {
                                    ...entry,
                                    message: {
                                        ...message,
                                        content: view.content,
                                        ...(view.userSegments
                                            ? { userSegments: view.userSegments }
                                            : {}),
                                        ...(view.agentProvenance
                                            ? { agentProvenance: view.agentProvenance }
                                            : {}),
                                        ...(view.attachments.length > 0
                                            ? { attachments: view.attachments }
                                            : {}),
                                    },
                                },
                            ];
                        }),
                    },
                });
                return;
            }
            if (
                (evt.type === "message_end" || evt.type === "message_start") &&
                evt.message.role === "user"
            ) {
                const view = viewUserContent(evt.message.content);
                if (view.empty) return;
                this.emit(PushMethods.Event, workspaceKey, e.sessionId, {
                    event: {
                        ...evt,
                        message: {
                            ...evt.message,
                            content: view.content,
                            ...(view.userSegments ? { userSegments: view.userSegments } : {}),
                            ...(view.agentProvenance
                                ? { agentProvenance: view.agentProvenance }
                                : {}),
                            ...(view.attachments.length > 0
                                ? { attachments: view.attachments }
                                : {}),
                        },
                    },
                });
                return;
            }
            this.emit(PushMethods.Event, workspaceKey, e.sessionId, {
                event: normalizeMessageUpdate(evt) as SessionEventPayload,
            });
        });
        wirePermissionPush({
            broker: ws.permissionBroker,
            workspace: workspaceKey,
            work: hooks.work,
            push: (method, sessionId, params) => this.emit(method, workspaceKey, sessionId, params),
            notice: (kind, sessionId) =>
                `${imPermissionNotice(kind, hooks.uiLocale())}${kind === "requested" ? sessionId : ""}`,
        });
        ws.on("session.attached", (e: RuntimePushEvent) => {
            this.emit(PushMethods.Attached, workspaceKey, e.sessionId, {});
            // Proactively push current task/plan store snapshots — covers
            // attaching to an existing session and the case where desktop
            // restarted without any subsequent mutation tool call.
            ws.publishCurrentTaskSnapshot(e.sessionId);
            ws.publishCurrentPlanSnapshot(e.sessionId);
        });
        ws.on("session.detached", (e: RuntimePushEvent) => {
            this.compaction.clearSession(workspaceKey, e.sessionId);
            if (botScope) hooks.onBotSessionEnded?.(botScope.botId, e.sessionId);
        });
        ws.on("session.error", (e: RuntimePushEvent) => {
            const errorMessage = e.error instanceof Error ? e.error.message : String(e.error);
            if (botScope) hooks.onBotSessionError?.(botScope.botId, e.sessionId, errorMessage);
            this.emit(PushMethods.Error, workspaceKey, e.sessionId, {
                error: errorMessage,
            });
        });
        ws.on("session.deleted", (e: { sessionId: SessionId }) => {
            this.compaction.clearSession(workspaceKey, e.sessionId);
            if (botScope) hooks.onBotSessionEnded?.(botScope.botId, e.sessionId);
            this.sessionDeleted(workspaceKey, e.sessionId);
        });
        ws.on("session.renamed", (e: { sessionId: SessionId; name: string }) => {
            this.emit(PushMethods.SessionRenamed, workspaceKey, e.sessionId, {
                name: e.name,
            });
            // IM routes announce before the first prompt writes its placeholder
            // title. Refresh the flat conversation list after that title lands;
            // otherwise the row shows chatId until the user opens the session.
            if (workspaceKey.startsWith(IM_CWD_PREFIX)) hooks.onImSessionRenamed();
        });
        ws.on("subagent.started", (e: SubagentStartedPayload) => {
            this.emit(PushMethods.SubagentStarted, workspaceKey, e.parentSessionId, e);
        });
        ws.on(
            "subagent.settled",
            (e: {
                parentSessionId: SessionId;
                parentToolCallId: string;
                subSessionId: SessionId;
                agentType: string;
                outcome: "completed" | "error" | "aborted";
                runId?: string;
                startedAt: number;
                settledAt: number;
            }) => {
                this.emit(PushMethods.SubagentSettled, workspaceKey, e.parentSessionId, {
                    parentSessionId: e.parentSessionId,
                    parentToolCallId: e.parentToolCallId,
                    subSessionId: e.subSessionId,
                    agentType: e.agentType,
                    outcome: e.outcome,
                    startedAt: e.startedAt,
                    settledAt: e.settledAt,
                    ...(e.runId ? { runId: e.runId } : {}),
                });
            },
        );
        ws.on(
            "subagent.spawned",
            (e: {
                parentSessionId: SessionId;
                parentToolCallId: string;
                subSessionId: SessionId;
                agentType: string;
                runId?: string;
                startedAt: number;
            }) => {
                this.emit(PushMethods.SubagentSpawned, workspaceKey, e.parentSessionId, {
                    parentSessionId: e.parentSessionId,
                    parentToolCallId: e.parentToolCallId,
                    subSessionId: e.subSessionId,
                    agentType: e.agentType,
                    startedAt: e.startedAt,
                    ...(e.runId ? { runId: e.runId } : {}),
                });
            },
        );
    }

    emit<M extends PushMethodName>(
        method: M,
        workspace: WorkspaceId,
        session: SessionId | undefined,
        params: PushParams<M>,
    ): void {
        // Structural routing metadata: the client uses sessionKind to decide
        // whether a frame belongs to the main session or a subagent session,
        // without depending on the "known child session set" arrival timing
        // (see ServerPush.sessionKind). Look up the AttachedSession's
        // sessionKind synchronously via the attached map; frames without
        // a session dimension leave it empty.
        const sessionKind =
            session !== undefined ? this.options.getSessionKind(workspace, session) : undefined;
        const frame =
            session === undefined
                ? makePushFrame({ method, workspace, session, sessionKind, params })
                : this.options.events.append(workspace, session, (seq) =>
                      makePushFrame({ method, workspace, session, sessionKind, seq, params }),
                  );
        void this.sendToClients(frame).catch((error) => log.warn("push delivery failed", error));
        // im:// workspaces additionally fan-out channel pushes (additive sink; no return; stdio always sends)
        if (workspace.startsWith(IM_CWD_PREFIX)) {
            const parsed = parseImCwd(workspace);
            // A session whose reply is being captured as a Work notice does not
            // also speak live: the same words would reach the peer twice, once
            // from here and once from the Work deliverer.
            // Only the model's own output is held: approval requests and other
            // server notices still reach the peer, or a run waiting on the
            // peer's approval would stall until its timeout.
            const event =
                method === PushMethods.Event
                    ? (params as { event?: { type?: string; message?: { role?: string } } }).event
                    : undefined;
            const inboundReply =
                session !== undefined &&
                event?.type === "message_end" &&
                event.message?.role === "assistant" &&
                this.options.work.ownsInboundReply(workspace, session);
            const held =
                session !== undefined &&
                method === PushMethods.Event &&
                (this.options.work.controller.isHoldingReplies(session, workspace) || inboundReply);
            // Child sessions report through their parent's tool result or Work
            // notice. They have no independent IM route and must not speak here.
            if (parsed && !held && sessionKind !== "subagent") {
                this.options.pushChannel(parsed.channelId, frame);
            }
        }
    }
}
