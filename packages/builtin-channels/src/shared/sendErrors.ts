/**
 * Maps SDK send failure to SendOutboundResult by reading exposed codes (code, httpStatus, errcode, node error codes); falls back to retryable.
 * Errs toward retrying: false retry ends in retryExhausted (cheap), false give-up loses the message (costly).
 */

import type { SendOutboundResult } from "../contract.ts";

/** Node/undici error codes that mean the network, not the request, failed. */
const TRANSIENT_NETWORK_CODES = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
]);

/** iLink `errcode` for an expired bot session: only a re-bind fixes it. */
const WECHAT_SESSION_EXPIRED = -14;

/** iLink `errcode` for send rejected (24h reply window expired, per-user send cap, or malformed payload). */
const WECHAT_SEND_REJECTED = -2;

interface ErrorShape {
    code?: unknown;
    httpStatus?: unknown;
    errcode?: unknown;
    isSendRejected?: unknown;
    name?: unknown;
    message?: unknown;
}

function shapeOf(error: unknown): ErrorShape {
    return typeof error === "object" && error !== null ? (error as ErrorShape) : {};
}

function messageOf(error: unknown): string {
    const m = shapeOf(error).message;
    return typeof m === "string" ? m : String(error);
}

/** A short, log-safe code: never the message, which can carry platform text. */
function codeOf(error: unknown, fallback: string): string {
    const shape = shapeOf(error);
    if (typeof shape.errcode === "number") return `errcode_${shape.errcode}`;
    if (typeof shape.httpStatus === "number") return `http_${shape.httpStatus}`;
    if (typeof shape.code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(shape.code)) {
        return shape.code.toLowerCase();
    }
    return fallback;
}

export function classifySendError(
    error: unknown,
): Exclude<SendOutboundResult, { kind: "confirmed" }> {
    const shape = shapeOf(error);

    if (shape.name === "NoContextError" || shape.code === "NO_CONTEXT") {
        return { kind: "permanentFailure", code: "no_context" };
    }

    if (shape.errcode === WECHAT_SESSION_EXPIRED) {
        return { kind: "unavailable", code: "session_expired" };
    }

    if (
        shape.isSendRejected === true ||
        (shape.name === "ApiError" && shape.errcode === WECHAT_SEND_REJECTED)
    ) {
        return { kind: "permanentFailure", code: "send_rejected" };
    }

    const status = typeof shape.httpStatus === "number" ? shape.httpStatus : undefined;
    if (status !== undefined) {
        if (status === 429) return { kind: "retryable", code: codeOf(error, "http_429") };
        if (status >= 500) return { kind: "retryable", code: codeOf(error, "http_5xx") };
        if (status === 401 || status === 403) {
            return { kind: "unavailable", code: codeOf(error, "unauthorized") };
        }
        if (status >= 400) return { kind: "permanentFailure", code: codeOf(error, "http_4xx") };
    }

    if (shape.name === "AuthError") return { kind: "unavailable", code: "auth" };

    if (typeof shape.code === "string" && TRANSIENT_NETWORK_CODES.has(shape.code)) {
        return { kind: "retryable", code: shape.code.toLowerCase() };
    }
    if (shape.name === "TransportError") return { kind: "retryable", code: "transport" };

    const message = messageOf(error).toLowerCase();
    if (message.includes("not connected") || message.includes("not authenticated")) {
        return { kind: "unavailable", code: "not_connected" };
    }
    if (message.includes("timeout") || message.includes("timed out")) {
        return { kind: "retryable", code: "timeout" };
    }

    return { kind: "retryable", code: codeOf(error, "send_failed") };
}
