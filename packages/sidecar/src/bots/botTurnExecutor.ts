/** Runtime execution of bot group turns and peer-DM turns over WorkspaceRuntime. */

import {
    type BotGroupActiveTool,
    type BotGroupHandoff,
    makeBotCwd,
    type SessionId,
    type SupportedLocale,
    type WorkspaceId,
} from "@taco-ai/protocol";
import type { CancelQueuedKind, SteerEnqueueResult } from "../runtime/harness/laneQueue.ts";
import type { ImageContent } from "../runtime/pi/types.ts";
import { SessionNotFoundError } from "../runtime/session/sessionLookup.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { type BotGroupTurnContext, withBotGroupTurnContext } from "../tags/botGroupContext.ts";
import { withInboundMessageMeta } from "../tags/messageMeta.ts";
import { withBotDirectRelayDepth } from "../tools/botClusterTools.ts";
import { withBotTurnGovernance } from "./botTurnContext.ts";

export interface BotTurnResult {
    readonly text: string;
    readonly noReply: boolean;
    readonly handoffs?: readonly BotGroupHandoff[];
}

interface BotDirectMessageTurnResult {
    readonly text: string;
}

export interface BotTurnExecutor {
    runGroupTurn(params: {
        readonly botId: string;
        readonly sessionId: SessionId;
        readonly promptText: string;
        readonly images?: ImageContent[];
        readonly senderLabel: string;
        readonly sentAt: number;
        readonly uiLocale?: SupportedLocale;
        readonly groupContext: Omit<BotGroupTurnContext, "noReply" | "noReplyReason" | "handoffs">;
        readonly onDraftDelta?: (delta: string) => void;
        /** Fired at each `tool_start` so the host can surface live tool activity. */
        readonly onActiveTool?: (tool: BotGroupActiveTool) => void;
        readonly signal: AbortSignal;
    }): Promise<BotTurnResult>;
    /** Inject a live mid-turn group update into an active member session's steer queue. */
    steerGroupTurn?(params: {
        readonly botId: string;
        readonly sessionId: SessionId;
        readonly text: string;
        readonly images?: ImageContent[];
    }): Promise<SteerEnqueueResult>;
    /** Cancel or reconcile a previously enqueued mid-turn steer entry. */
    cancelGroupSteer?(params: {
        readonly botId: string;
        readonly sessionId: SessionId;
        readonly entryId: string;
    }): Promise<CancelQueuedKind>;
    runDirectMessageTurn(params: {
        readonly toBotId: string;
        readonly sessionId: SessionId;
        readonly promptText: string;
        readonly senderLabel: string;
        readonly sentAt: number;
        readonly relayDepth: number;
        readonly workTracked?: boolean;
        readonly externallyInfluenced?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<BotDirectMessageTurnResult | undefined>;
}

/** Extract the final assistant text from a pi harness event stream. */
function extractAssistantText(event: unknown): string | undefined {
    if (!event || typeof event !== "object") return undefined;
    const e = event as {
        type?: string;
        message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
    };
    if (e.type !== "message_end" || e.message?.role !== "assistant") return undefined;
    const parts = (e.message.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text ?? "");
    return parts.join("").trim();
}

function extractTextDelta(event: unknown): string | undefined {
    if (!event || typeof event !== "object") return undefined;
    const e = event as {
        type?: string;
        assistantMessageEvent?: { type?: string; delta?: string };
    };
    if (e.type !== "message_update") return undefined;
    if (
        e.assistantMessageEvent?.type === "text_delta" &&
        typeof e.assistantMessageEvent.delta === "string"
    ) {
        return e.assistantMessageEvent.delta;
    }
    return undefined;
}

/** Extract a live tool-activity snapshot from a harness `tool_start` event. */
function extractActiveTool(event: unknown): BotGroupActiveTool | undefined {
    if (!event || typeof event !== "object") return undefined;
    const e = event as { type?: string; toolName?: string };
    if (e.type !== "tool_start" || typeof e.toolName !== "string" || e.toolName.length === 0) {
        return undefined;
    }
    return { name: e.toolName };
}

export interface RuntimeBotTurnExecutorOptions {
    /** Override the max wait for an in-flight session compaction (defaults to `CompactionController`'s 90_000 ms budget). */
    readonly compactionWaitMs?: number;
}

/** Production `BotTurnExecutor` backed by `SidecarServer.ensureWorkspace("bot://<id>")`. */
export function createRuntimeBotTurnExecutor(
    ensureWorkspace: (cwd: WorkspaceId) => Promise<WorkspaceRuntime>,
    options?: RuntimeBotTurnExecutorOptions,
): BotTurnExecutor {
    const compactionWaitMs = options?.compactionWaitMs;

    async function ensureBotSession(ws: WorkspaceRuntime, sessionId: SessionId) {
        try {
            await ws.openSession(sessionId);
        } catch (err) {
            if (!(err instanceof SessionNotFoundError)) throw err;
            await ws.createSession(sessionId);
        }
        return ws.attach(sessionId);
    }

    async function waitForBotCompaction(
        attached: Awaited<ReturnType<typeof ensureBotSession>>,
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (signal?.aborted) return false;
        const settled = await attached.awaitCompactionSettled({
            ...(compactionWaitMs !== undefined ? { timeoutMs: compactionWaitMs } : {}),
            signal,
            cancelPendingAuto: true,
        });
        if (signal?.aborted) return false;
        if (!settled) {
            throw new Error("session compaction is still in progress; retry shortly");
        }
        return true;
    }

    return {
        async runGroupTurn(params) {
            const ws = await ensureWorkspace(makeBotCwd(params.botId));
            const attached = await ensureBotSession(ws, params.sessionId);
            if (!(await waitForBotCompaction(attached, params.signal))) {
                return { text: "", noReply: true };
            }
            let finalText = "";
            const onEvent = (event: unknown) => {
                const delta = extractTextDelta(event);
                if (delta) params.onDraftDelta?.(delta);
                const tool = extractActiveTool(event);
                if (tool) params.onActiveTool?.(tool);
                const text = extractAssistantText(event);
                if (text !== undefined) finalText = text;
            };
            const onAbort = () => {
                void attached.abort().catch(() => undefined);
            };
            attached.on("event", onEvent);
            params.signal.addEventListener("abort", onAbort, { once: true });
            try {
                if (params.signal.aborted) return { text: "", noReply: true };
                let noReply = false;
                let handoffs: BotGroupHandoff[] = [];
                await withBotTurnGovernance(
                    {
                        origin: "bot-group",
                        botId: params.botId,
                        workTracked: false,
                        ...(params.groupContext.externallyInfluenced
                            ? { externallyInfluenced: true }
                            : {}),
                    },
                    async () => {
                        await withBotGroupTurnContext(params.groupContext, async (handle) => {
                            await withInboundMessageMeta(
                                ws.workspaceKey,
                                params.sessionId,
                                { sender: params.senderLabel, sentAt: params.sentAt },
                                async () => {
                                    await attached.prompt(
                                        params.promptText,
                                        params.images,
                                        params.uiLocale,
                                    );
                                },
                            );
                            noReply = handle.noReply;
                            handoffs = [...handle.handoffs];
                        });
                    },
                );
                return {
                    text: finalText.trim(),
                    noReply,
                    ...(handoffs.length > 0 ? { handoffs } : {}),
                };
            } finally {
                params.signal.removeEventListener("abort", onAbort);
                attached.off("event", onEvent);
            }
        },

        async steerGroupTurn(params) {
            const ws = await ensureWorkspace(makeBotCwd(params.botId));
            const attached = await ensureBotSession(ws, params.sessionId);
            return attached.enqueue("steer", params.text, params.images);
        },

        async cancelGroupSteer(params) {
            const ws = await ensureWorkspace(makeBotCwd(params.botId));
            const attached = await ensureBotSession(ws, params.sessionId);
            return attached.cancelQueued(params.entryId);
        },

        async runDirectMessageTurn(params) {
            const ws = await ensureWorkspace(makeBotCwd(params.toBotId));
            const attached = await ensureBotSession(ws, params.sessionId);
            if (!(await waitForBotCompaction(attached, params.signal))) {
                return { text: "" };
            }
            let finalText = "";
            const onEvent = (event: unknown) => {
                const text = extractAssistantText(event);
                if (text !== undefined) finalText = text;
            };
            const onAbort = () => {
                void attached.abort().catch(() => undefined);
            };
            attached.on("event", onEvent);
            params.signal?.addEventListener("abort", onAbort, { once: true });
            try {
                if (params.signal?.aborted) return { text: "" };
                await withBotTurnGovernance(
                    {
                        origin: "bot-dm",
                        botId: params.toBotId,
                        workTracked: params.workTracked === true,
                        ...(params.externallyInfluenced ? { externallyInfluenced: true } : {}),
                    },
                    () =>
                        withBotDirectRelayDepth(params.relayDepth, async () => {
                            await withInboundMessageMeta(
                                ws.workspaceKey,
                                params.sessionId,
                                { sender: params.senderLabel, sentAt: params.sentAt },
                                async () => {
                                    await attached.prompt(params.promptText);
                                },
                            );
                        }),
                );
                return { text: finalText.trim() };
            } finally {
                params.signal?.removeEventListener("abort", onAbort);
                attached.off("event", onEvent);
            }
        },
    };
}
