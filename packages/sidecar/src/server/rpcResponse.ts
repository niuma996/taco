/**
 * Small pure helpers shared by the per-connection `SidecarServer` (in
 * `server.ts`) and any future callers that need to mint RpcResponse frames
 * or normalise thrown errors into them.
 *
 * Pulled out of `server.ts` so the helpers can be unit-tested in
 * isolation and the giant class file shrinks below the 1000-line cap.
 */

import {
    ErrorCodes,
    jsonRpcErrorCode,
    type RpcError,
    type RpcId,
    type RpcResponse,
} from "@taco-ai/protocol";
import { DomainError } from "../lib/domainError.ts";
import { isAbortedTurn } from "../runtime/harness/harnessErrors.ts";
import type { CommandResponse } from "./rpcTypes.ts";

export type { CommandResponse } from "./rpcTypes.ts";

/**
 * Internal envelope for command-execution results: either the raw
 * success payload or an already-shaped error. Lives in this module
 * because both `toCommandOutcome` and `withRequestId` move between
 * CommandResponse and CommandOutcome, and keeping them next to the helpers
 * avoids a cyclic import with `server.ts`.
 */
export type CommandOutcome =
    | { ok: true; result: unknown }
    | { ok: false; error: { code: string; message: string; data?: unknown } };

/** Wrap a `CommandResponse` in the leaner `CommandOutcome` shape the
 *  active-turn cache stores. */
export function toCommandOutcome(response: CommandResponse): CommandOutcome {
    return response.ok
        ? { ok: true, result: response.result }
        : { ok: false, error: response.error };
}

/**
 * Build the wire error body: numeric code for JSON-RPC, semantic code and
 * method payload under `data`. A non-object payload is wrapped so it cannot
 * clobber `code`.
 */
function wireError(code: string, message: string, data: unknown): RpcError {
    const payload =
        data === undefined
            ? {}
            : typeof data === "object" && data !== null && !Array.isArray(data)
              ? (data as Record<string, unknown>)
              : { details: data };
    return { code: jsonRpcErrorCode(code), message, data: { ...payload, code } };
}

/** Convert an in-process response into the JSON-RPC 2.0 wire frame. */
export function toWireResponse(response: CommandResponse): RpcResponse {
    return response.ok
        ? {
              jsonrpc: "2.0",
              id: response.id,
              result: response.result === undefined ? null : response.result,
          }
        : {
              jsonrpc: "2.0",
              id: response.id,
              error: wireError(response.error.code, response.error.message, response.error.data),
          };
}

/** Attach an RPC `id` back to a `CommandOutcome` to mint an in-process frame. */
export function withRequestId(id: RpcId, outcome: CommandOutcome): CommandResponse {
    return outcome.ok
        ? { id, ok: true, result: outcome.result }
        : { id, ok: false, error: outcome.error };
}

/** Mint a success frame for `id`. */
export function ok(id: RpcId, result: unknown): CommandResponse {
    return { id, ok: true, result };
}

/** Mint an error frame for `id`. `id` is null when the request could not be parsed. */
export function err(
    id: RpcId | null,
    code: string,
    message: string,
    data?: unknown,
): CommandResponse {
    return { id, ok: false, error: { code, message, data } };
}

/** Build the routing key (`workspace\0sessionId`) the active-turn
 *  cache uses to coalesce turns across RPC frames, or `undefined` if
 *  `params` is missing either field. The NUL separator keeps the two
 *  segments unambiguous — plain concatenation would collide keys like
 *  ("/foo" + "bar/x") with ("/foobar" + "/x"). */
export function getTurnKey(params: unknown): string | undefined {
    if (!params || typeof params !== "object") return undefined;
    const { workspace, sessionId } = params as { workspace?: unknown; sessionId?: unknown };
    if (typeof workspace !== "string" || typeof sessionId !== "string") return undefined;
    return `${workspace}\0${sessionId}`;
}

/**
 * Convert any throwable to RpcResponse.error.
 *
 * Safety contract:
 *   - DomainError (including RpcHandlerError): re-thrown as a coded frame;
 *     code/message/data are ours and already safe.
 *   - Any other error: we don't control its message content, so we
 *     sanitise it (truncate to 200 chars, redact long alphanumeric tokens
 *     and UUIDs, prefix with "[upstream] ") and set code = "internal".
 *     This gives users enough to diagnose without becoming a leak channel.
 */
export function normalizeError(id: RpcId, e: unknown): CommandResponse {
    // Internal queue admission failed after harness acceptance. The caller must
    // inspect the same operation, and session.create must not roll it back.
    if (
        e instanceof Error &&
        "code" in e &&
        (e as { code?: unknown }).code === ErrorCodes.QueueRecoveryRequired
    )
        return err(id, ErrorCodes.QueueRecoveryRequired, "accepted Work operation needs recovery");
    if (e instanceof DomainError) {
        return err(id, e.rpcCode, e.message, e.data);
    }
    // A stopped turn is an outcome, not a fault, and its message is our own
    // ("session.prompt aborted"), so it passes through unredacted.
    if (isAbortedTurn(e)) {
        const aborted = e as Error & { queuePreserved?: true };
        return err(
            id,
            ErrorCodes.Aborted,
            aborted.message,
            aborted.queuePreserved ? { reason: "queued_steer_interrupt" } : undefined,
        );
    }
    // Non-contract error — redact the upstream message.
    const raw = e instanceof Error ? e.message : String(e);
    return err(id, ErrorCodes.Internal, redactUpstreamMessage(raw));
}

/**
 * Truncate + redact sensitive substrings (API keys, UUIDs, etc.).
 * Deliberately conservative: prefer over-redacting to under-redacting.
 */
export function redactUpstreamMessage(raw: string): string {
    if (raw.length === 0) return "[upstream] error";
    // UUID first (sk-ant-api03-abc... unhyphenated keys also match long token regex;
    // 32 hex also matches the long token regex; match the more specific UUID pattern first)
    let s = raw.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "…uuid");
    // Long alphanumeric tokens (sk-ant-api03-..., gsk-... etc.) replaced with mask
    s = s.replace(/[A-Za-z0-9_-]{20,}/g, "…XXXX");
    // Truncate to 200 chars
    if (s.length > 200) s = `${s.slice(0, 197)}…`;
    return `[upstream] ${s}`;
}
