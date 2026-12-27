/**
 * Harness error model (pi 0.85): expected failures RETURNED as Result.err(TaggedError) ({ok:false} is normal flow); invariant violations THROWN as HarnessFault.
 * Tagged errors are Error subclasses discriminated by _tag string, not prototype (instanceof HarnessFault is false) — test via factory .is() or _tag.
 */

import { LaneBusy } from "@taco-ai/pi-harness";

/** Any pi tagged error, seen through its discriminant. */
interface TaggedLike {
    readonly _tag?: unknown;
    readonly message?: unknown;
}

/**
 * Convert a returned `Result` error into a throwable `Error`.
 *
 * Tagged errors already extend `Error`, so this mostly annotates them with the
 * operation that produced them — the tag alone ("LaneBusy") does not say which
 * call failed.
 */
export function toHarnessError(operation: string, error: unknown): Error {
    if (error instanceof Error) {
        const tag = (error as TaggedLike)._tag;
        const label = typeof tag === "string" ? tag : error.name;
        const wrapped = new Error(`${operation} failed (${label}): ${error.message}`, {
            cause: error,
        });
        // Preserve the discriminant so downstream guards (isBusyError) still
        // classify the wrapper, not just the original.
        Object.defineProperty(wrapped, "_tag", { value: tag, enumerable: false });
        return wrapped;
    }
    return new Error(`${operation} failed: ${String(error)}`);
}

/** The subset of pi's OperationResultRecord that describes a non-success run. */
interface TerminalOutcome {
    readonly status: string;
    readonly queuePreserved?: true;
    readonly error?: { readonly code?: string; readonly message?: string };
}

/**
 * toTerminalError — converts non-completed operation outcome to throwable Error: run reached terminal state without reply (model unavailable, hook declined, aborted) and run resolved ok:true, so reason exists ONLY in record.error {code,message}.
 * Preserves code for RPC mapping and always includes status (aborted without error distinguishable from failure).
 */
export function toTerminalError(operation: string, outcome: TerminalOutcome): Error {
    const code = outcome.error?.code;
    const detail = outcome.error?.message;
    const label = code ? `${outcome.status}/${code}` : outcome.status;
    const error = new Error(detail ? `${operation} ${label}: ${detail}` : `${operation} ${label}`);
    if (code !== undefined) {
        Object.defineProperty(error, "code", { value: code, enumerable: false });
    }
    Object.defineProperty(error, "terminalStatus", { value: outcome.status, enumerable: false });
    if (outcome.queuePreserved) Object.defineProperty(error, "queuePreserved", { value: true });
    return error;
}

/**
 * Whether an error is a turn that was stopped rather than one that failed.
 * An abort is a normal outcome; RPC layers map it to its own wire code so a
 * caller that only sees the response can still tell the two apart.
 */
export function isAbortedTurn(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    return (error as { terminalStatus?: unknown }).terminalStatus === "aborted";
}

/** Error representing a run stopped because it reached `maxTurns`. */
export class MaxTurnsReachedError extends Error {
    readonly _tag = "MaxTurnsReached" as const;
    readonly maxTurnsReached = true as const;

    constructor(operation: string, operationId: string) {
        super(`${operation} reached maxTurns (operationId=${operationId})`);
        this.name = "MaxTurnsReachedError";
    }
}

/**
 * Convert a run that stopped at its `maxTurns` cap into a throwable Error so
 * callers (such as subagentRunner) can distinguish turn-cap partial completion
 * from normal completion or failure.
 */
export function toMaxTurnsError(operation: string, operationId: string): MaxTurnsReachedError {
    return new MaxTurnsReachedError(operation, operationId);
}

/** Whether an error represents a run stopped because it reached `maxTurns`. */
export function isMaxTurnsReached(error: unknown): boolean {
    if (error instanceof MaxTurnsReachedError) return true;
    if (typeof error !== "object" || error === null) return false;
    return (
        (error as TaggedLike)._tag === "MaxTurnsReached" ||
        (error as { maxTurnsReached?: unknown }).maxTurnsReached === true
    );
}

/**
 * Whether a value represents pi's "lane is already running something" signal.
 *
 * Matches the tagged error directly and a `toHarnessError` wrapper around it.
 * `toHarnessError` preserves `_tag` so the wrapper is still classified here.
 */
export function isBusyError(error: unknown): boolean {
    if (LaneBusy.is(error)) return true;
    if (typeof error !== "object" || error === null) return false;
    return (error as TaggedLike)._tag === "LaneBusy";
}
