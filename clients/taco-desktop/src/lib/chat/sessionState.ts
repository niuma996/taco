import type {
    CommandPermissionRequest,
    SessionSnapshot,
    TaskItem,
    TaskListMeta,
    TasksUpdatedParams,
} from "@taco-ai/protocol";
import { AGENT_TOOL_NAMES, type QueuedUiItem, type UiMessage } from "./chatUtils";

export type SessionExecution = "unknown" | "idle" | "running";
export type SessionSync = "current" | "recovering" | "incomplete";

export function executionFromRuntime(
    runtime: NonNullable<SessionSnapshot["runtime"]>,
): "idle" | "running" {
    return runtime.operation?.kind === "run" ? "running" : "idle";
}
export type BackgroundSubagentState = "running" | "completed" | "error" | "aborted";
export interface SubagentSpawnedEntry {
    subSessionId: string;
    agentType: string;
    parentToolCallId: string;
}
interface SessionTaskSnapshot {
    active: TasksUpdatedParams["active"];
    history: TaskListMeta[];
    updatedAt: number;
}
export interface SessionPlanState {
    active: boolean;
    currentSlug: string | null;
}
interface SessionHistoryDetail {
    tasks: TaskItem[];
    loadedAt: number;
}
export interface SessionState {
    messages: UiMessage[];
    askUserPending: Record<string, true>;
    agentToolPending: Record<string, true>;
    backgroundSubagents: Record<string, BackgroundSubagentState>;
    backgroundRunIds: Record<string, string>;
    execution: SessionExecution;
    sync: SessionSync;
    kind: "main" | "subagent";
    historyLoaded: boolean;
    truncated: boolean;
    cacheBytes: number;
    lastAccess: number;
    revision: number;
    /**
     * Globally monotonic version bumped when `messages` changes in a way that can
     * affect `deriveSubagents`. Relies on assistant `tools` arrays (and their
     * elements/details) remaining immutable — any tool mutation must replace the
     * `tools` array reference.
     */
    subagentInputVersion: number;
    executionRevision?: number;
    operation?: NonNullable<SessionSnapshot["runtime"]>["operation"];
    historyRequestRevision?: number;
    messageVersions: Record<string, number>;
    /** A turn is in flight for this session (mirrors `execution === "running"`). */
    pending: boolean;
    /** Server-authoritative follow-up queue rows for this session. */
    queued: QueuedUiItem[];
    /** Latest task-list snapshot pushed or hydrated for this session. */
    taskSnapshot?: SessionTaskSnapshot;
    /** Latest plan-mode state pushed or hydrated for this session. */
    planState?: SessionPlanState;
    /** Lazily fetched task details per history list id. */
    historyDetails: Record<string, SessionHistoryDetail>;
}

interface SessionWorkspace {
    activeSession?: string;
    sessionStatesById: Record<string, SessionState>;
    pendingCommandPermissions: Record<string, CommandPermissionRequest>;
    sessionCachePins?: Record<string, number>;
}

export const SESSION_CACHE_MAX_IDLE = 10;
const SESSION_CACHE_BYTE_BUDGET = 8 * 1024 * 1024;
export const SESSION_CACHE_ACTIVE_BYTE_BUDGET = 2 * 1024 * 1024;
const transcriptMessageBytes = new WeakMap<UiMessage, number>();
const transcriptEncoder = new TextEncoder();
let nextSubagentInputVersion = 0;

export function createSessionState(): SessionState {
    return {
        messages: [],
        askUserPending: {},
        agentToolPending: {},
        backgroundSubagents: {},
        backgroundRunIds: {},
        execution: "unknown",
        sync: "recovering",
        kind: "main",
        historyLoaded: false,
        truncated: false,
        cacheBytes: 0,
        lastAccess: 0,
        revision: 0,
        subagentInputVersion: 0,
        messageVersions: {},
        pending: false,
        queued: [],
        historyDetails: {},
    };
}

export function getSessionState(
    ws: Pick<SessionWorkspace, "sessionStatesById"> | undefined,
    sid: string,
): SessionState | undefined {
    return ws?.sessionStatesById[sid];
}

/** A complete transcript can be reused without a history read; execution may still be unknown. */
export function hasSessionCache(
    ws: Pick<SessionWorkspace, "sessionStatesById"> | undefined,
    sid: string,
): boolean {
    const session = getSessionState(ws, sid);
    return session?.sync === "current" && !session.truncated;
}

function messageBytes(message: UiMessage): number {
    let size = transcriptMessageBytes.get(message);
    if (size === undefined) {
        size = transcriptEncoder.encode(JSON.stringify(message)).byteLength;
        transcriptMessageBytes.set(message, size);
    }
    return size;
}

/** Exact JSON UTF-8 size; published messages and their nested data must remain immutable. */
export function transcriptBytes(messages: UiMessage[]): number {
    // Brackets and commas are ASCII; per-message JSON preserves escaping and nested payloads.
    let bytes = 2 + Math.max(0, messages.length - 1);
    for (const message of messages) {
        bytes += messageBytes(message);
    }
    return bytes;
}

export function updateSessionMessages(session: SessionState, messages: UiMessage[]): SessionState {
    if (session.messages === messages) return session;
    const revision = session.revision + 1;
    // Fast path for streaming tail updates: same length, identical prefix refs, same tail identity key.
    if (
        session.revision > 0 &&
        session.cacheBytes > 0 &&
        messages.length > 0 &&
        messages.length === session.messages.length
    ) {
        const lastIdx = messages.length - 1;
        const prevLast = session.messages[lastIdx];
        const nextLast = messages[lastIdx];
        if (prevLast !== undefined && nextLast !== undefined && prevLast !== nextLast) {
            const lastKey = messageIdentityKey(nextLast);
            if (
                messageIdentityKey(prevLast) === lastKey &&
                Object.hasOwn(session.messageVersions, lastKey)
            ) {
                let prefixMatch = true;
                for (let i = 0; i < lastIdx; i++) {
                    if (session.messages[i] !== messages[i]) {
                        prefixMatch = false;
                        break;
                    }
                }
                if (prefixMatch) {
                    const messageVersions = { ...session.messageVersions, [lastKey]: revision };
                    const cacheBytes =
                        session.cacheBytes - messageBytes(prevLast) + messageBytes(nextLast);
                    const subagentUnchanged =
                        prevLast.kind === "assistant" &&
                        nextLast.kind === "assistant" &&
                        prevLast.tools === nextLast.tools;
                    return {
                        ...session,
                        messages,
                        revision,
                        subagentInputVersion: subagentUnchanged
                            ? session.subagentInputVersion
                            : ++nextSubagentInputVersion,
                        messageVersions,
                        cacheBytes,
                    };
                }
            }
        }
    }
    const previous = new Map(session.messages.map((m) => [messageIdentityKey(m), m]));
    const messageVersions: Record<string, number> = {};
    for (const message of messages) {
        const key = messageIdentityKey(message);
        messageVersions[key] =
            previous.get(key) === message ? (session.messageVersions[key] ?? 0) : revision;
    }
    return {
        ...session,
        messages,
        revision,
        subagentInputVersion: ++nextSubagentInputVersion,
        messageVersions,
        cacheBytes: transcriptBytes(messages),
    };
}

// History and live streams use different entry ids for the same role/timestamp.
export function messageIdentityKey(message: UiMessage): string {
    if (message.kind === "user" && message.agentProvenance?.messageId)
        return `user-agent:${message.agentProvenance.messageId}`;
    return `${message.kind}:${message.kind === "assistant" || message.kind === "user" ? (message.ts ?? message.id) : message.id}`;
}

/** Only messages changed after the history request may override an overlapping history entry. */
export function mergeSessionHistory(session: SessionState, history: UiMessage[]): SessionState {
    const live = new Map(session.messages.map((m) => [messageIdentityKey(m), m]));
    const seen = new Set<string>();
    const messages = history.map((message) => {
        const key = messageIdentityKey(message);
        seen.add(key);
        const cached = live.get(key);
        if (session.truncated && cached && message.text.endsWith(cached.text)) {
            if (message.kind === "assistant" && cached.kind === "assistant") {
                return {
                    ...message,
                    tools: (message.tools ?? []).map((tool) => {
                        const liveTool = (cached.tools ?? []).find((t) => t.id === tool.id);
                        const trimmed = (
                            liveTool?.details as { cacheTruncated?: boolean } | undefined
                        )?.cacheTruncated;
                        return liveTool &&
                            !trimmed &&
                            (session.messageVersions[key] ?? 0) >
                                (session.historyRequestRevision ?? 0)
                            ? liveTool
                            : tool;
                    }),
                };
            }
            return message;
        }
        return cached && (session.messageVersions[key] ?? 0) > (session.historyRequestRevision ?? 0)
            ? cached
            : message;
    });
    for (const message of session.messages) {
        const changedSinceRead = (session.messageVersions[messageIdentityKey(message)] ?? 0) > 0;
        const pendingInteraction =
            message.kind === "assistant" &&
            (message.tools ?? []).some((t) => session.askUserPending[t.id]);
        if (!seen.has(messageIdentityKey(message)) && (changedSinceRead || pendingInteraction))
            messages.push(message);
    }
    const merged = updateSessionMessages(
        session,
        messages.length === history.length && messages.every((m, i) => m === history[i])
            ? history
            : messages,
    );
    const toolIds = new Set(
        history.flatMap((m) => (m.kind === "assistant" ? (m.tools ?? []).map((t) => t.id) : [])),
    );
    const askUserPending: Record<string, true> = {};
    const retainedIds = new Set(
        merged.messages.flatMap((m) =>
            m.kind === "assistant" ? (m.tools ?? []).map((t) => t.id) : [],
        ),
    );
    for (const [id] of Object.entries(session.askUserPending))
        if (!toolIds.has(id) && retainedIds.has(id)) askUserPending[id] = true;
    for (const message of merged.messages) {
        if (message.kind !== "assistant") continue;
        for (const tool of message.tools ?? []) {
            const details = tool.details as { waiting?: boolean; answers?: unknown } | undefined;
            if (
                (tool.name === "askUser" || tool.name === "planExit") &&
                details?.waiting === true &&
                !details.answers
            )
                askUserPending[tool.id] = true;
        }
    }
    const truncationCovered =
        !session.truncated ||
        session.messages.every((message) =>
            history.some(
                (h) =>
                    messageIdentityKey(h) === messageIdentityKey(message) &&
                    h.text.endsWith(message.text),
            ),
        );
    return {
        ...merged,
        askUserPending,
        sync: truncationCovered ? "current" : "incomplete",
        historyLoaded: true,
        truncated: !truncationCovered,
        historyRequestRevision: undefined,
    };
}

/** Keep compact agent cards when cache trimming drops the transcript around them. */
function preserveSubagentTopology(original: UiMessage[], retained: UiMessage[]): UiMessage[] {
    const retainedIds = new Set(retained.map((message) => message.id));
    const cards = original.flatMap((message) => {
        if (message.kind !== "assistant" || retainedIds.has(message.id)) return [];
        const tools = message.tools.filter(
            (tool) => AGENT_TOOL_NAMES.has(tool.name) || tool.name === "chatToAgent",
        );
        return tools.length > 0 ? [{ ...message, text: "", thinking: [], tools }] : [];
    });
    return cards.length > 0 ? [...cards, ...retained] : retained;
}

export function enforceSessionCache<T extends SessionWorkspace>(ws: T): T {
    let sessions: Record<string, SessionState> = ws.sessionStatesById;
    const set = (sid: string, s: SessionState | undefined) => {
        if (sessions === ws.sessionStatesById) sessions = { ...sessions };
        if (s) sessions[sid] = s;
        else delete sessions[sid];
    };
    const protectedSession = (sid: string, s: SessionState) =>
        sid === ws.activeSession ||
        (ws.sessionCachePins?.[sid] ?? 0) > 0 ||
        s.pending ||
        s.execution !== "idle" ||
        s.sync !== "current" ||
        Object.keys(s.askUserPending).length > 0 ||
        Object.keys(s.agentToolPending).length > 0 ||
        Object.values(s.backgroundSubagents).includes("running") ||
        s.queued.length > 0 ||
        Object.values(ws.pendingCommandPermissions).some(
            (r) => r.sessionId === sid || r.displaySessionId === sid,
        );
    const idle = Object.entries(sessions)
        .filter(([sid, s]) => !protectedSession(sid, s))
        .sort((a, b) => b[1].lastAccess - a[1].lastAccess);
    for (const [sid] of idle.slice(SESSION_CACHE_MAX_IDLE)) set(sid, undefined);
    let bytes = Object.values(sessions).reduce((sum, s) => sum + s.cacheBytes, 0);
    for (const [sid, s] of idle.slice(0, SESSION_CACHE_MAX_IDLE).reverse()) {
        if (bytes <= SESSION_CACHE_BYTE_BUDGET) break;
        set(sid, undefined);
        bytes -= s.cacheBytes;
    }
    // Protected sessions share the total budget; loss remains visible to recovery.
    // Only sessions that actually hold cached bytes divide the budget so metadata-only
    // entries cannot shrink active transcripts.
    const protectedCount = Object.entries(sessions).filter(
        ([sid, session]) => session.cacheBytes > 0 && protectedSession(sid, session),
    ).length;
    const tailBudget = Math.min(
        SESSION_CACHE_ACTIVE_BYTE_BUDGET,
        Math.floor(SESSION_CACHE_BYTE_BUDGET / Math.max(1, protectedCount)),
    );
    for (const [sid, session] of Object.entries(sessions)) {
        if (!protectedSession(sid, session) || session.cacheBytes <= tailBudget) continue;
        let messages = session.messages;
        let size = session.cacheBytes;
        while (messages.length > 1 && size > tailBudget) {
            messages = messages.slice(Math.max(1, Math.floor(messages.length / 2)));
            size = transcriptBytes(preserveSubagentTopology(session.messages, messages));
        }
        if (size > tailBudget) {
            const last = messages.at(-1);
            if (!last) continue;
            const text = last.text.slice(-Math.floor(tailBudget / 16));
            const base = { id: last.id, ts: last.ts, text };
            messages = [
                last.kind === "assistant"
                    ? {
                          ...base,
                          kind: "assistant",
                          thinking: [],
                          tools: (last.tools ?? []).slice(-16).map((tool) =>
                              new TextEncoder().encode(JSON.stringify(tool)).byteLength >
                              tailBudget / 64
                                  ? {
                                        id: tool.id,
                                        name: tool.name,
                                        status: tool.status,
                                        args: {},
                                        resultText: tool.resultText?.slice(
                                            -Math.floor(tailBudget / 256),
                                        ),
                                        details: { cacheTruncated: true },
                                    }
                                  : tool,
                          ),
                      }
                    : { ...base, kind: last.kind },
            ];
        }
        set(sid, {
            ...updateSessionMessages(session, preserveSubagentTopology(session.messages, messages)),
            truncated: true,
        });
    }
    return sessions === ws.sessionStatesById ? ws : { ...ws, sessionStatesById: sessions };
}
