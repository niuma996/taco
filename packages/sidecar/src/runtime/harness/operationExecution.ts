import { AsyncLocalStorage } from "node:async_hooks";
import { harnessContext } from "../../lib/harnessContext.ts";
import type { AgentLane, Context, ImageContent } from "../pi/types.ts";
import { isBusyError, toHarnessError } from "./harnessErrors.ts";

export interface PromptExecutionOptions {
    readonly maxTurns?: number;
    readonly abortOnSignal?: boolean;
}

export interface PromptOperation {
    readonly operationId: string;
    /** Apply admission-dependent session state before driving an accepted operation. */
    readonly onAccepted?: () => void;
}

interface ManagedOperation extends PromptOperation {
    readonly sessionId: string;
    readonly beforeAccept: (operationId: string) => Promise<void>;
    readonly afterAccept: (operationId: string) => Promise<void>;
    claimed?: boolean;
}

const executions = new AsyncLocalStorage<ManagedOperation>();

/** Scope one admission to its execution session; nested tools cannot inherit its identity. */
export function withManagedOperation<T>(
    operation: ManagedOperation,
    run: () => Promise<T>,
): Promise<T> {
    return executions.run(operation, run);
}

export function managedOperationId(sessionId: string): string | undefined {
    const operation = executions.getStore();
    return operation?.sessionId === sessionId ? operation.operationId : undefined;
}

export function claimManagedOperation(sessionId: string): ManagedOperation | undefined {
    const operation = executions.getStore();
    if (!operation || operation.claimed || operation.sessionId !== sessionId) return undefined;
    operation.claimed = true;
    return operation;
}

async function drivePromptOutcome(
    lane: AgentLane,
    operationId: string,
    context: Context,
    options?: PromptExecutionOptions,
) {
    const driven = await lane.drive(
        {
            operationId,
            waitForRetry: true,
            ...(options?.abortOnSignal && context.abortSignal ? { abortOnSignal: true } : {}),
        },
        context,
    );
    if (!driven.ok) return driven;
    if (driven.value.kind === "settled") return { ok: true as const, value: driven.value.outcome };
    if (driven.value.reason === "deferred") {
        return {
            ok: true as const,
            value: {
                operationId,
                status: "suspended" as const,
                deferred: driven.value.deferred,
            },
        };
    }
    throw new Error("operation returned an unwaited retry");
}

/** Accept and drive a prompt without an explicit idempotency key (for `maxTurns` / `abortOnSignal`). */
export async function acceptAndDrivePrompt(
    lane: AgentLane,
    text: string,
    images: ImageContent[] | undefined,
    context: Context,
    options?: PromptExecutionOptions,
) {
    const accepted = await lane.accept(
        {
            kind: "prompt",
            prompt: text,
            images,
            ...(options?.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
        },
        context,
    );
    if (!accepted.ok) return accepted;
    return drivePromptOutcome(lane, accepted.value.operationId, context, options);
}

/**
 * Execute one prompt operation idempotently. Keeps the `getResult` guard before
 * `managed.beforeAccept` so an already-settled id never triggers acceptance side
 * effects, then relies on `lane.acceptIdempotent` to avoid inspect-then-accept races.
 */
export async function executePromptOperation(
    lane: AgentLane,
    operation: PromptOperation,
    text: string,
    images: ImageContent[] | undefined,
    context: Context,
    managed?: ManagedOperation,
    options?: PromptExecutionOptions,
) {
    const existing = await lane.getResult(operation.operationId, harnessContext);
    if (existing) return existing;
    await managed?.beforeAccept(operation.operationId);
    const accepted = await lane.acceptIdempotent(
        {
            kind: "prompt",
            operationId: operation.operationId,
            prompt: text,
            images,
            ...(options?.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
        },
        context,
    );
    if (!accepted.ok) {
        if (managed && isBusyError(accepted.error)) managed.claimed = false;
        throw toHarnessError("session.accept", accepted.error);
    }
    if (accepted.value.status === "settled") return accepted.value.outcome;
    await managed?.afterAccept(operation.operationId);
    operation.onAccepted?.();
    const driven = await drivePromptOutcome(lane, operation.operationId, context, options);
    if (!driven.ok) throw toHarnessError("session.drive", driven.error);
    return driven.value;
}
