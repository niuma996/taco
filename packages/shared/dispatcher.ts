/**
 * NDJSON frame dispatcher — core push/response pairing logic.
 *
 * Given a raw NDJSON line, recognize push frames (have `method`) vs response
 * frames; resolve responses to pending Promises; dispatch pushes to subscribers.
 *
 * Transport (spawn / Tauri invoke / other) is supplied by the caller. Must run
 * in the browser, so no `node:events` — a minimal pub/sub replaces EventEmitter.
 */

import {
    asSessionId,
    asWorkspaceId,
    type RpcErrorData,
    type RpcId,
    readRpcErrorCode,
    type ServerPush,
    WORKSPACE_ANY,
} from "@taco-ai/protocol";
import { describeRpcError } from "./rpcError.js";

type Listener<T> = (value: T) => void;

/** Minimal pub/sub — replaces node:events. Supports on/off and one-shot unsubscribe. */
class TinyEmitter<T> {
    private readonly listeners = new Set<Listener<T>>();

    on(handler: Listener<T>): () => void {
        this.listeners.add(handler);
        return () => this.off(handler);
    }

    off(handler: Listener<T>): void {
        this.listeners.delete(handler);
    }

    emit(value: T): void {
        // Iterate over a copy so handlers may unsubscribe themselves.
        for (const h of [...this.listeners]) {
            try {
                h(value);
            } catch (err) {
                // Swallow — listener errors must not affect siblings; the warn channel catches them.
                console.error("dispatcher listener error:", err);
            }
        }
    }
}

interface PendingEntry {
    workspace: string;
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
}

/** JSON-RPC ids are typed, so `"1"` and `1` stay distinct entries. */
function pendingKey(id: RpcId): string {
    return `${typeof id}:${id}`;
}

/** An error carrying the server-side `error.code` / `data` fields. */
export class RpcRemoteError extends Error {
    code: string;
    data?: unknown;
    constructor(code: string, message: string, data?: unknown) {
        super(message);
        this.name = "RpcRemoteError";
        this.code = code;
        this.data = data;
    }
}

export class FrameDispatcher {
    private readonly pending = new Map<string, PendingEntry>();
    private readonly pushBus = new TinyEmitter<ServerPush>();
    private readonly warnBus = new TinyEmitter<unknown>();

    /** Register a pending request — resolved when the server replies. */
    registerPending(id: RpcId, workspace = "*"): Promise<unknown> {
        return new Promise<unknown>((resolve, reject) => {
            this.pending.set(pendingKey(id), { workspace, resolve, reject });
        });
    }

    /** Reject one request, for transport send failures and request deadlines. */
    rejectPending(id: RpcId, reason: Error): void {
        const key = pendingKey(id);
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        entry.reject(reason);
    }

    /** Reject only requests routed to a sidecar process that has exited. */
    rejectWorkspacePending(workspace: string, reason: Error): void {
        for (const [id, entry] of this.pending) {
            if (entry.workspace !== workspace) continue;
            this.pending.delete(id);
            entry.reject(reason);
        }
    }

    /** Reject every pending request (e.g. on client dispose). */
    rejectAllPending(reason: Error): void {
        for (const [, entry] of this.pending) {
            entry.reject(reason);
        }
        this.pending.clear();
    }

    /** Process one NDJSON object (already JSON.parse'd). */
    handleFrame(frame: unknown): void {
        try {
            if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
                this.warnBus.emit({ unknownFrame: frame });
                return;
            }
            const f = frame as {
                jsonrpc?: unknown;
                id?: unknown;
                method?: unknown;
                workspace?: unknown;
                session?: unknown;
                seq?: unknown;
                sessionKind?: unknown;
                params?: unknown;
                result?: unknown;
                error?: unknown;
            };

            if (f.jsonrpc !== "2.0") {
                this.warnBus.emit({ unknownFrame: frame });
                return;
            }

            // Push notifications carry `method` and no id. A response carries
            // an id and exactly one of `result` / `error`.
            if (typeof f.method !== "string") {
                const id = typeof f.id === "string" || typeof f.id === "number" ? f.id : undefined;
                const hasResult = "result" in f;
                const hasError = "error" in f;
                const isResponse = id !== undefined && hasResult !== hasError;
                if (!isResponse) {
                    this.warnBus.emit({ unknownFrame: frame });
                    return;
                }
                if (
                    hasError &&
                    (!f.error || typeof f.error !== "object" || Array.isArray(f.error))
                ) {
                    this.warnBus.emit({ unknownFrame: frame });
                    return;
                }
                const entry = this.pending.get(pendingKey(id));
                if (!entry) {
                    this.warnBus.emit({ unknownResponse: frame });
                    return;
                }
                this.pending.delete(pendingKey(id));
                if (hasResult) {
                    entry.resolve(f.result);
                    return;
                }
                const wire = f.error as { code?: unknown; message?: unknown; data?: unknown };
                const data =
                    wire.data && typeof wire.data === "object" && !Array.isArray(wire.data)
                        ? (wire.data as RpcErrorData)
                        : undefined;
                const numericCode = typeof wire.code === "number" ? wire.code : undefined;
                const code =
                    readRpcErrorCode({ code: numericCode ?? 0, message: "", data }) ??
                    (numericCode !== undefined ? String(numericCode) : "unknown");
                const msg = typeof wire.message === "string" ? wire.message : "rpc failed";
                const { code: _code, ...payload } = data ?? {};
                const detail =
                    data !== undefined
                        ? Object.keys(payload).length > 0
                            ? payload
                            : undefined
                        : wire.data;
                entry.reject(new RpcRemoteError(code, describeRpcError(code, msg, detail), detail));
                return;
            }

            if ("id" in f) {
                this.warnBus.emit({ unknownFrame: frame });
                return;
            }

            // Push notification: `method` is required, routing fields optional.
            const push: ServerPush = {
                jsonrpc: "2.0",
                method: f.method,
                // A push with no workspace dimension is process-level.
                workspace:
                    typeof f.workspace === "string" ? asWorkspaceId(f.workspace) : WORKSPACE_ANY,
                session: typeof f.session === "string" ? asSessionId(f.session) : undefined,
                seq: typeof f.seq === "number" && Number.isSafeInteger(f.seq) ? f.seq : undefined,
                sessionKind:
                    f.sessionKind === "main" || f.sessionKind === "subagent"
                        ? f.sessionKind
                        : undefined,
                params: f.params,
            };
            this.pushBus.emit(push);
        } catch (e) {
            this.warnBus.emit({ dispatchError: String(e), frame });
        }
    }

    /** Register a typed push-dispatch listener; returns an unsubscribe handle. */
    onPush(handler: (p: ServerPush) => void): () => void {
        return this.pushBus.on(handler);
    }

    /** Subscribe to parse/unknown-frame warnings. */
    onWarning(handler: (info: unknown) => void): () => void {
        return this.warnBus.on(handler);
    }
}

/** Splits NDJSON text into lines and feeds them to the dispatcher, handling partial-line buffering. */
export class NdjsonLineBuffer {
    private buffer = "";
    constructor(private readonly onLine: (line: string) => void) {}

    /** Append a stream chunk (may contain multiple or partial lines). */
    push(chunk: string): void {
        this.buffer = `${this.buffer}${chunk}`;
        let nl = this.buffer.indexOf("\n");
        while (nl >= 0) {
            const raw = this.buffer.slice(0, nl).trim();
            this.buffer = this.buffer.slice(nl + 1);
            if (raw) this.onLine(raw);
            nl = this.buffer.indexOf("\n");
        }
    }
}
