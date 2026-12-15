/**
 * Error code constants — stable semantic codes for taco failures. The string
 * value travels on the wire inside `RpcResponse.error.data.code`; the numeric
 * JSON-RPC code is derived from it via {@link jsonRpcErrorCode}.
 *
 * Rules for new entries: codes may be ADDED in minor versions; renaming or
 * removal is a major-version bump. The string values are wire-stable and
 * external clients may key behavior off them.
 */

import type { RpcError } from "./frames.js";

/** Error code constants. The string values are wire-stable. */
export const ErrorCodes = {
    /** Inbound line was not valid JSON (JSON-RPC -32700). */
    ParseError: "parse_error",
    /** Frame was JSON but not a valid JSON-RPC request (JSON-RPC -32600). */
    InvalidRequest: "invalid_request",
    /** Caller-supplied params failed type/schema validation (includes path info when available). */
    InvalidParams: "invalid_params",
    /** Server state doesn't permit the requested operation. */
    InvalidState: "invalid_state",
    /** Client protocol version not compatible with sidecar. */
    IncompatibleProtocol: "incompatible_protocol",
    /** A value (env var, config field) was set but unusable. */
    InvalidValue: "invalid_value",
    /** Resource not found (session, workspace, skill, etc.). */
    NotFound: "not_found",
    /** Memory.upsert id conflict (target id exists for add / missing for replace). */
    IdConflict: "id_conflict",
    /** Memory write lost the baseHash race; client must re-read and retry. */
    MemoryConflict: "memory_conflict",
    /** Session snapshot was concurrently mutated mid-read. */
    SnapshotUnstable: "snapshot_unstable",
    /** checkpoints.restore failed (file changed under us, etc.). */
    CheckpointRestoreFailed: "checkpoint_restore_failed",
    /**
     * A channel's optional runtime SDK is not installed on this host.
     * `error.data` carries {@link ChannelSdkMissingData}.
     */
    ChannelSdkMissing: "channel_sdk_missing",
    /** RPC called before `initialize` completed. */
    NotInitialized: "not_initialized",
    /** Unknown method name. */
    UnknownMethod: "unknown_method",
    /**
     * The `(workspace, session)` cannot start a turn right now: another turn
     * command is active, an in-flight compaction did not settle, or the harness
     * reported busy. Transient — callers may retry.
     */
    SessionBusy: "session_busy",
    /** commandId reuse with mismatched params. */
    CommandIdConflict: "command_id_conflict",
    /**
     * The turn was stopped before it finished (`session.abort`, or a stop from
     * another client). A normal outcome, not a fault: callers that track the
     * turn record it as cancelled.
     */
    Aborted: "aborted",
    /**
     * An accepted Work operation could not persist its running state. The
     * caller must inspect that operation instead of rolling it back.
     */
    QueueRecoveryRequired: "queue_recovery_required",
    /** Catch-all internal server error. */
    Internal: "internal",
} as const;

/** Union of all error code string literals. */
export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/**
 * Numeric codes for the JSON-RPC `error.code` field. The first five are the
 * standard range; taco application codes occupy -32001..-32099 and -32000 is
 * the fallback for an ad-hoc code with no table entry (the string still rides
 * in `error.data.code`, so nothing is lost).
 */
export const JsonRpcErrorCodes = {
    ParseError: -32700,
    InvalidRequest: -32600,
    MethodNotFound: -32601,
    InvalidParams: -32602,
    InternalError: -32603,
    /** Generic application error for codes outside {@link ErrorCodes}. */
    ApplicationError: -32000,
    NotInitialized: -32001,
    IncompatibleProtocol: -32002,
    InvalidState: -32003,
    InvalidValue: -32004,
    NotFound: -32005,
    IdConflict: -32006,
    MemoryConflict: -32007,
    SnapshotUnstable: -32008,
    CheckpointRestoreFailed: -32009,
    ChannelSdkMissing: -32010,
    SessionBusy: -32011,
    CommandIdConflict: -32012,
    Aborted: -32013,
    QueueRecoveryRequired: -32014,
} as const;

/** Every semantic code has a fixed numeric slot; the Record makes omissions a build error. */
const NUMERIC_CODE_BY_ERROR: Record<ErrorCode, number> = {
    [ErrorCodes.ParseError]: JsonRpcErrorCodes.ParseError,
    [ErrorCodes.InvalidRequest]: JsonRpcErrorCodes.InvalidRequest,
    [ErrorCodes.InvalidParams]: JsonRpcErrorCodes.InvalidParams,
    [ErrorCodes.InvalidState]: JsonRpcErrorCodes.InvalidState,
    [ErrorCodes.IncompatibleProtocol]: JsonRpcErrorCodes.IncompatibleProtocol,
    [ErrorCodes.InvalidValue]: JsonRpcErrorCodes.InvalidValue,
    [ErrorCodes.NotFound]: JsonRpcErrorCodes.NotFound,
    [ErrorCodes.IdConflict]: JsonRpcErrorCodes.IdConflict,
    [ErrorCodes.MemoryConflict]: JsonRpcErrorCodes.MemoryConflict,
    [ErrorCodes.SnapshotUnstable]: JsonRpcErrorCodes.SnapshotUnstable,
    [ErrorCodes.CheckpointRestoreFailed]: JsonRpcErrorCodes.CheckpointRestoreFailed,
    [ErrorCodes.ChannelSdkMissing]: JsonRpcErrorCodes.ChannelSdkMissing,
    [ErrorCodes.NotInitialized]: JsonRpcErrorCodes.NotInitialized,
    [ErrorCodes.UnknownMethod]: JsonRpcErrorCodes.MethodNotFound,
    [ErrorCodes.SessionBusy]: JsonRpcErrorCodes.SessionBusy,
    [ErrorCodes.CommandIdConflict]: JsonRpcErrorCodes.CommandIdConflict,
    [ErrorCodes.Aborted]: JsonRpcErrorCodes.Aborted,
    [ErrorCodes.QueueRecoveryRequired]: JsonRpcErrorCodes.QueueRecoveryRequired,
    [ErrorCodes.Internal]: JsonRpcErrorCodes.InternalError,
};

/** Map a semantic taco error code to its numeric JSON-RPC code. */
export function jsonRpcErrorCode(code: string): number {
    return Object.hasOwn(NUMERIC_CODE_BY_ERROR, code)
        ? NUMERIC_CODE_BY_ERROR[code as ErrorCode]
        : JsonRpcErrorCodes.ApplicationError;
}

/**
 * Read the semantic taco code back out of a wire error. Returns undefined for
 * a malformed payload; callers that only need "did it fail" can ignore it.
 */
export function readRpcErrorCode(error: RpcError): string | undefined {
    const code = error.data?.code;
    return typeof code === "string" ? code : undefined;
}

/**
 * One schema-validation failure, as reported in `error.data.issues`.
 *
 * `path` is the JSON-pointer token list of the offending field (empty for the
 * root object), `message` the schema's own reason, and `schema` the pointer
 * into the schema that rejected it.
 */
export interface RpcValidationIssue {
    path: string[];
    message: string;
    schema: string;
}

/** The `error.data` payload carried by an `invalid_params` schema failure.
 *  This is the method payload before the wire envelope adds the reserved
 *  `code` field; it is not the on-wire `error.data` shape. */
export interface RpcValidationErrorData {
    issues: RpcValidationIssue[];
}

/** The `error.data` payload carried by a `channel_sdk_missing` failure. */
export interface ChannelSdkMissingData {
    /** Channel whose SDK is absent (e.g. "wechat"). */
    channel: string;
    /** npm package to install (e.g. "@wechatbot/wechatbot"). */
    package: string;
}

/**
 * Read validation issues out of an `error.data` payload.
 *
 * Returns `undefined` when the payload is not the shape the sidecar sends —
 * a caller must treat "no issues" and "unexpected data" the same way rather
 * than trusting the field.
 */
export function readValidationIssues(data: unknown): RpcValidationIssue[] | undefined {
    if (typeof data !== "object" || data === null) return undefined;
    const issues = (data as { issues?: unknown }).issues;
    if (!Array.isArray(issues)) return undefined;
    const parsed: RpcValidationIssue[] = [];
    for (const issue of issues) {
        if (typeof issue !== "object" || issue === null) continue;
        const { path, message, schema } = issue as Partial<RpcValidationIssue>;
        if (!Array.isArray(path) || typeof message !== "string") continue;
        parsed.push({
            path: path.filter((token): token is string => typeof token === "string"),
            message,
            schema: typeof schema === "string" ? schema : "",
        });
    }
    return parsed.length > 0 ? parsed : undefined;
}
