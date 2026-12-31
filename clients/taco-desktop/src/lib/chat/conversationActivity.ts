import type { SessionTarget } from "@taco-ai/protocol";
import type { UiMessage } from "./chatUtils";
import { getSessionState } from "./sessionState";
import type { WorkspaceState } from "./workspaceReducer";

export function conversationActivityKey(target: SessionTarget): string {
    return JSON.stringify([target.workspace, target.sessionId]);
}

/** Canonical runtime state is authoritative; approvals can be displayed on a parent chat. */
export function getConversationActivity(ws: WorkspaceState | undefined, sid: string) {
    const session = getSessionState(ws, sid);
    const messages = session?.messages ?? [];
    const latestVisible = [...messages]
        .reverse()
        .find((message) => message.kind === "system" || message.kind !== "tool");
    return {
        running: session
            ? session.pending ||
              session.execution === "running" ||
              Object.keys(session.agentToolPending).length > 0 ||
              Object.values(session.backgroundSubagents).includes("running")
            : false,
        waiting: Boolean(
            (session !== undefined && Object.keys(session.askUserPending).length > 0) ||
                Object.values(ws?.pendingCommandPermissions ?? {}).some(
                    (request) => request.sessionId === sid || request.displaySessionId === sid,
                ),
        ),
        incomplete: session?.sync === "incomplete",
        error: latestVisible?.kind === "system" && latestVisible.text.startsWith("[session.error]"),
    };
}

export type SessionAttentionState = "blocked" | "working" | "done" | "idle";

/** Priority order: blocked (waiting or error) > working > done (unread) > idle. */
export function deriveAttentionState(
    activity: Pick<ReturnType<typeof getConversationActivity>, "running" | "waiting" | "error">,
    unread = false,
): SessionAttentionState {
    if (activity.waiting || activity.error) return "blocked";
    if (activity.running) return "working";
    if (unread) return "done";
    return "idle";
}

export function summarizeConversationActivity(
    items: ReadonlyArray<
        Pick<
            ReturnType<typeof getConversationActivity>,
            "running" | "waiting" | "incomplete" | "error"
        > & { unread?: boolean }
    >,
) {
    const summary = {
        running: items.some((item) => item.running),
        waiting: items.some((item) => item.waiting),
        incomplete: items.some((item) => item.incomplete),
        error: items.some((item) => item.error),
        unread: items.some((item) => item.unread),
    };
    return {
        ...summary,
        attention: deriveAttentionState(summary, summary.unread),
    };
}

/**
 * Return the next session waiting on user input (approval or askUser) across visible
 * workspaces in deterministic cyclic order. Excludes sticky historical errors and
 * hidden worktrees; returns `null` when nothing else needs action.
 */
export function pickNextBlockedTarget(
    workspaces: Record<string, WorkspaceState>,
    currentTarget: SessionTarget | null,
    options?: { readonly hiddenWorkspaces?: ReadonlySet<string> },
): SessionTarget | null {
    const hidden = options?.hiddenWorkspaces;
    const targets: SessionTarget[] = [];
    const cwds = Object.keys(workspaces).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const cwd of cwds) {
        if (hidden?.has(cwd)) continue;
        const ws = workspaces[cwd];
        if (!ws) continue;
        const sids = new Set<string>(Object.keys(ws.sessionStatesById));
        for (const request of Object.values(ws.pendingCommandPermissions)) {
            const sid = request.displaySessionId ?? request.sessionId;
            if (sid) sids.add(sid);
        }
        const sortedSids = [...sids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const sid of sortedSids) {
            if (getConversationActivity(ws, sid).waiting) {
                targets.push({ workspace: cwd, sessionId: sid });
            }
        }
    }
    if (targets.length === 0) return null;
    if (currentTarget) {
        const idx = targets.findIndex(
            (target) =>
                target.workspace === currentTarget.workspace &&
                target.sessionId === currentTarget.sessionId,
        );
        if (idx >= 0) {
            if (targets.length === 1) return null;
            return targets[(idx + 1) % targets.length] ?? null;
        }
    }
    return targets[0] ?? null;
}

interface MessageFingerprint {
    timestamp: number;
    hash: number;
    assistantContentHash?: number;
    wasLive?: boolean;
}

export interface ConversationWatermark {
    initialized: boolean;
    latestTimestamp: number;
    fingerprints: Map<string, MessageFingerprint>;
    observed: WeakSet<UiMessage[]>;
}

export function createConversationWatermark(): ConversationWatermark {
    return {
        initialized: false,
        latestTimestamp: 0,
        fingerprints: new Map(),
        observed: new WeakSet(),
    };
}

// Keep only small hashes for the recent tail; never retain transcript strings or arrays.
function fingerprint(message: UiMessage, includeTools = true): number {
    const content = JSON.stringify([
        message.text,
        message.kind === "assistant" ? message.thinking.map((block) => block.thinking) : undefined,
        includeTools && message.kind === "assistant"
            ? message.tools.map((tool) => [tool.id, tool.name, tool.resultText])
            : undefined,
    ]);
    let hash = 2166136261;
    for (let i = 0; i < content.length; i++)
        hash = Math.imul(hash ^ content.charCodeAt(i), 16777619);
    return hash;
}

/** A first history/snapshot load establishes a baseline; a first live incoming message is activity.
 * The timestamp watermark survives eviction and the bounded fingerprint tail recognizes streaming
 * changes at the same timestamp. Old history repairs and status-only changes never become unread.
 */
export function observeConversationMessages(
    watermark: ConversationWatermark,
    messages: UiMessage[],
    historyLoaded: boolean,
    startedAt: number,
    isRunning = false,
): boolean {
    const recent = messages
        .filter((message) => message.kind !== "system" && Number.isFinite(message.ts))
        .slice(-32);
    const liveAssistant = isRunning
        ? [...recent].reverse().find((message) => message.kind === "assistant")
        : undefined;
    const liveKey = liveAssistant ? `assistant:${liveAssistant.ts}` : undefined;
    if (liveKey) {
        const previous = watermark.fingerprints.get(liveKey);
        if (previous) previous.wasLive = true;
    }
    if (watermark.observed.has(messages)) return false;
    watermark.observed.add(messages);
    let changed = false;
    const fingerprints = new Map(watermark.fingerprints);
    const grouped = new Map<string, MessageFingerprint>();
    for (const message of recent) {
        // Live and persisted IDs differ; role and original timestamp survive recovery.
        // Fold timestamp collisions together so replay cannot compare one sibling to another.
        const key = `${message.kind}:${message.ts}`;
        const hash = Math.imul(
            (grouped.get(key)?.hash ?? 2166136261) ^ fingerprint(message),
            16777619,
        );
        const assistantContentHash =
            message.kind === "assistant"
                ? Math.imul(
                      (grouped.get(key)?.assistantContentHash ?? 2166136261) ^
                          fingerprint(message, false),
                      16777619,
                  )
                : undefined;
        grouped.set(key, {
            timestamp: message.ts,
            hash,
            assistantContentHash,
            wasLive: key === liveKey || watermark.fingerprints.get(key)?.wasLive,
        });
    }
    for (const [key, current] of grouped) {
        const previous = watermark.fingerprints.get(key);
        const recentActivity =
            current.timestamp > startedAt &&
            (watermark.initialized || !historyLoaded) &&
            (current.timestamp > watermark.latestTimestamp ||
                (previous !== undefined && previous.hash !== current.hash));
        // An ongoing reply keeps its original pre-launch timestamp. Compare its established
        // text/thinking baseline even after it finishes; historical tool repairs are excluded.
        const continuedReply =
            previous !== undefined &&
            current.wasLive &&
            previous.assistantContentHash !== current.assistantContentHash;
        if (recentActivity || continuedReply) changed = true;
        fingerprints.set(key, current);
    }
    watermark.fingerprints = new Map(
        [...fingerprints].sort((a, b) => b[1].timestamp - a[1].timestamp).slice(0, 32),
    );
    for (const message of recent)
        watermark.latestTimestamp = Math.max(watermark.latestTimestamp, message.ts);
    watermark.initialized = true;
    return changed;
}
