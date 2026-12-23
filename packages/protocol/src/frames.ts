/**
 * Wire frames — request/response/push shapes, routing keys, hello+capabilities.
 * No cross-file imports; the rest of the protocol depends on this.
 */

// Routing keys

// Branded identity strings. On the wire all three are plain strings (JSON has
// no nominal types), but distinct types in code — passing a workspace id where
// a session id is expected is a compile error instead of a silent cross-wire
// mixup. Raw strings enter through the `as*Id` factories: the single choke
// point, which also rejects empty strings.
declare const idBrand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [idBrand]: B };

/**
 * WorkspaceId = normalized cwd absolute path, im:// virtual IM workspace, or bot:// workspace. Reserved "*" marks no-workspace dimension (process pushes/RPCs) — valid brand for asWorkspaceId but never pass where a real directory is expected.
 */
export type WorkspaceId = Brand<string, "WorkspaceId">;

/** The no-workspace sentinel — see {@link WorkspaceId}. */
export const WORKSPACE_ANY = "*" as WorkspaceId;

/** Languages the desktop UI knows how to render. */
export type SupportedLocale = "zh" | "en";

/** Session ID, server-generated. Clients may pass an id to reuse one. */
export type SessionId = Brand<string, "SessionId">;

/** A conversation's routing identity, captured when an operation is triggered. */
export interface SessionTarget {
    readonly workspace: string;
    readonly sessionId: string;
}

/** Tool call correlation id — links tool_call_start/update/end pushes and `AssistantMessage.content[].id`. */
export type ToolCallId = Brand<string, "ToolCallId">;

/** Brand a raw string as a {@link WorkspaceId}. Throws on an empty string. */
export function asWorkspaceId(raw: string): WorkspaceId {
    if (raw.trim() === "") throw new TypeError("WorkspaceId must be a non-empty string");
    return raw as WorkspaceId;
}

/** Brand a raw string as a {@link SessionId}. Throws on an empty string. */
export function asSessionId(raw: string): SessionId {
    if (raw.trim() === "") throw new TypeError("SessionId must be a non-empty string");
    return raw as SessionId;
}

/** Brand a raw string as a {@link ToolCallId}. Throws on an empty string. */
export function asToolCallId(raw: string): ToolCallId {
    if (raw.trim() === "") throw new TypeError("ToolCallId must be a non-empty string");
    return raw as ToolCallId;
}

/**
 * CompactionFailureReason — shared by session.compact result and session.compaction_finished push (clients branch on code, never message text; lives here to avoid session.ts ↔ push.ts cycle).
 * aborted (caller cancelled), timeout (ran out of time), cancelled (explicit cancel skip), busy (session busy), nothing (no context, not error), harness_error (unexpected harness failure).
 */
export type CompactionFailureReason =
    | "aborted"
    | "timeout"
    | "cancelled"
    | "busy"
    | "nothing"
    | "harness_error";

/**
 * SIDECAR_PROTOCOL_VERSION — wire compatibility: major mismatch not interoperable; minor bump also refused when older daemon would fail or drop new fields (minor history in docs/sidecar-protocol.md).
 * 3.0 is first-class bots baseline (bot:// workspaces/groups/templates, bindings, namespace.action camelCase names, no-params schemas, partialResult object, entry associations, layer refs, folded apiKeys, required wire fields, typed session.event payload union; legacy aliases/capabilities/session.detached removed).
 */
export const SIDECAR_PROTOCOL_VERSION = { major: 3, minor: 0 } as const;

/**
 * Client-side gate for a sidecar's advertised protocol version. Semver-ish but
 * deliberately not semver-compat: major must match exactly, and the sidecar's
 * minor must be >= the client's. New response vocabulary requires capability
 * negotiation or a major bump; a minor alone cannot protect older readers.
 * An older sidecar may lack methods
 * the client calls, so the client must reject it up front rather than fail on a
 * specific RPC at runtime. A missing/malformed protocol field rejects.
 */
export function isCompatibleSidecarProtocol(sidecar: { major: unknown; minor: unknown }): boolean {
    return (
        sidecar.major === SIDECAR_PROTOCOL_VERSION.major &&
        typeof sidecar.minor === "number" &&
        Number.isInteger(sidecar.minor) &&
        sidecar.minor >= SIDECAR_PROTOCOL_VERSION.minor
    );
}

/**
 * Server-side gate for an incoming `initialize` request's client protocol
 * version. Direction-aware counterpart to `isCompatibleSidecarProtocol`:
 * the server accepts a client whose major matches exactly and whose minor
 * is `<=` the server's. A client with a newer minor is rejected — the
 * server cannot honour methods it doesn't know about. A missing/malformed
 * protocol field rejects.
 */
export function isCompatibleClientProtocol(client: { major: unknown; minor: unknown }): boolean {
    return (
        client.major === SIDECAR_PROTOCOL_VERSION.major &&
        typeof client.minor === "number" &&
        Number.isInteger(client.minor) &&
        client.minor >= 0 &&
        client.minor <= SIDECAR_PROTOCOL_VERSION.minor
    );
}

/**
 * Client-declared capabilities negotiated via the `initialize` RPC. The
 * shape is open so clients can opt into response vocabulary independently of
 * method availability. Declarations belong to a connection, never the process.
 */
export interface ClientCapabilities {
    uiLocale?: SupportedLocale;
    [extension: string]: unknown;
}

/**
 * `initialize` RPC params — first client → server request on a connection.
 * Carries the client's protocol version (the server validates it with
 * `isCompatibleClientProtocol`) and the client's capability declaration.
 */
export interface InitializeParams {
    protocolVersion: { major: number; minor: number };
    clientCapabilities: ClientCapabilities;
}

/**
 * `initialize` RPC result — authoritative server capability advertisement.
 * `serverCapabilities` is the single source of truth for what this sidecar
 * process supports.
 */
export interface InitializeResult {
    serverVersion: string;
    serverCapabilities: SidecarCapabilities;
    protocolVersion: typeof SIDECAR_PROTOCOL_VERSION;
    /**
     * Stable for the lifetime of one sidecar process. Clients use it to detect
     * daemon replacement across reconnects.
     */
    instanceId: string;
    /** OS process id, for diagnostics only. */
    pid: number;
    /**
     * Version of the on-disk session-history format (`SessionHistoryEntry.payload`)
     * this sidecar can read. History payloads are passthroughs of pi's jsonl
     * entries, which the wire protocol version does NOT cover — a pi upgrade can
     * change the format without touching `protocolVersion`. Clients should refuse
     * to render history from a sidecar advertising a version they don't understand.
     */
    sessionFormatVersion: number;
}

/** Session-history format the current sidecar build can read (pi jsonl `version`). */
export const CURRENT_SESSION_FORMAT_VERSION = 3;

/**
 * Push / RPC / channel / extension / experimental flags a sidecar advertises
 * at startup. Stable strings — never translate, never reuse. All fields are
 * additive: adding a capability does not require a protocol minor bump, and
 * bumping the protocol minor does not require new capabilities.
 */
export interface SidecarCapabilities {
    /** Pull-RPC method names the sidecar registers. Push methods live in
     * `pushes` and are NOT included here. */
    methods: readonly string[];
    /** Push method names the sidecar will emit. */
    pushes: readonly string[];
    /** Channel ids the sidecar actually started (IM, web, ...). */
    channels?: readonly string[];
    /** Experimental / unstable capabilities — gating on these is at the
     * client's risk; absent means the client didn't opt in. */
    experimental?: readonly string[];
}

/**
 * Image attached to a user prompt — `data` is raw base64 (no `data:` prefix),
 * aligned with `@earendil-works/pi-ai`'s `ImageContent`.
 */
export type ImageInput = {
    type: "image";
    data: string;
    mimeType: string;
};

// Pull (request/response) protocol
//
// The outer envelope is JSON-RPC 2.0: `jsonrpc`, `id`, `method` / `result` /
// `error`. Taco extensions that the base protocol has no slot for ride as
// extra members — `commandId` on requests, and the routing fields
// (`workspace`, `session`, `seq`, `sessionKind`) on push notifications.

/** JSON-RPC id. Taco clients mint string ids; numeric ids are accepted for interop. */
export type RpcId = string | number;

/** All client → sidecar RPC requests. */
export interface RpcRequest<TParams = unknown> {
    jsonrpc: "2.0";
    id: RpcId;
    /** Stable caller-generated identity for retry-safe mutating commands. */
    commandId?: string;
    method: string;
    params: TParams;
}

/**
 * In-process call shape — the same request minus the wire envelope. Tools,
 * the scheduler and IM ingress call `dispatchRpc` directly and never
 * serialize; only `ConnectionServer` requires the full {@link RpcRequest}.
 */
export type RpcCall<TParams = unknown> = Omit<RpcRequest<TParams>, "jsonrpc">;

/**
 * Error body. `code` is the JSON-RPC numeric code (standard range
 * -32700..-32603, taco application codes -32001..-32099). It is lossy for
 * callers that branch on the semantic error, so the stable taco string is
 * repeated in `data.code` together with the method-specific payload.
 */
export interface RpcError {
    code: number;
    message: string;
    data?: RpcErrorData;
}

/** `error.data` — the stable taco code plus the method-specific payload.
 *  `code` is reserved: wire encoding overwrites a payload field of that name. */
export interface RpcErrorData {
    /** One of {@link ErrorCodes} (or an ad-hoc server code). */
    code: string;
    [key: string]: unknown;
}

/** Server → client RPC responses. `id` is null only when the request could not be parsed. */
export type RpcResponse<TResult = unknown> =
    | { jsonrpc: "2.0"; id: RpcId; result: TResult }
    | { jsonrpc: "2.0"; id: RpcId | null; error: RpcError };

// Push (server-initiated)

/**
 * All server-pushed events use one JSON-RPC notification: no `id`, so a
 * client never replies. Clients dispatch by `ev.method` / `ev.params`. The
 * target is "all clients holding the workspace handle".
 */
export interface ServerPush<TParams = unknown> {
    jsonrpc: "2.0";
    method: string;
    workspace: WorkspaceId;
    session?: SessionId;
    /**
     * Monotonic per-(workspace, session) stream sequence. Absent for
     * process-wide pushes. See "Session Event Replay" in
     * `docs/sidecar-protocol.md` for gap detection and resetRequired rules.
     */
    seq?: number;
    /**
     * Session kind for this frame — clients use this to route events
     * to the main vs. subagent session. Defaults to "main".
     */
    sessionKind?: "main" | "subagent";
    params: TParams;
}
