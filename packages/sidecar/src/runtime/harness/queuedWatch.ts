/**
 * queuedWatch — tracks a followUp queued behind running turn until actual outcome (enqueue is not work done; scheduler must not mark Work finished on enqueue alone).
 * Watcher created before prompt send, buffers session events: resolves on queue_item_settled (placed -> its run_end gives outcome; cancelled/aborted -> dropped) or session detach/delete.
 */

import type { AgentMessage } from "../pi/types.ts";
import { resolveWaitingInteraction } from "../session/waitingInteraction.ts";
import type { AttachedSession } from "./attachedSession.ts";

export type QueuedOutcome =
    /** Placed and answered; `message` is the run's final assistant message. */
    | { kind: "answered"; message: AgentMessage | null }
    /** Placed, then the run that carried it was stopped. */
    | { kind: "aborted" }
    /** Placed, then the run that carried it failed. */
    | { kind: "failed"; message: string }
    /** Left the queue without ever running. */
    | { kind: "dropped" };

export interface QueuedWatch {
    /** Resolves once the entry's fate is known. */
    wait(entryId: string): Promise<QueuedOutcome>;
    /** Stop buffering. Call when the turn did not queue anything. */
    stop(): void;
}

interface LaneEvent {
    type?: string;
    runId?: string;
    entryId?: string;
    operationId?: string;
    outcome?: "placed" | "cancelled" | "aborted";
    message?: AgentMessage;
    status?: string;
    error?: { message?: string };
}

/** What this module needs from a workspace runtime: its session lifecycle events. */
export interface SessionLifecycleSource {
    on(
        event: "session.detached" | "session.deleted",
        fn: (e: { sessionId: string }) => void,
    ): unknown;
    off(
        event: "session.detached" | "session.deleted",
        fn: (e: { sessionId: string }) => void,
    ): unknown;
}

export function createQueuedWatch(
    lifecycle: SessionLifecycleSource,
    attached: Pick<AttachedSession, "on" | "off">,
    sessionId: string,
): QueuedWatch {
    /** Placed entries waiting for their owning run's `run_end`, keyed by `operationId ?? ""`. */
    const inFlightByRun = new Map<string, Set<string>>();
    /** Outcomes that arrived before `wait(entryId)` was called (or already resolved). */
    const settledOutcomes = new Map<string, QueuedOutcome>();
    let lastAssistant: AgentMessage | null = null;
    let stopped = false;

    const waiters = new Map<string, (outcome: QueuedOutcome) => void>();

    const settle = (entryId: string, outcome: QueuedOutcome): void => {
        if (!settledOutcomes.has(entryId)) settledOutcomes.set(entryId, outcome);
        const resolve = waiters.get(entryId);
        if (!resolve) return;
        waiters.delete(entryId);
        resolve(outcome);
    };

    const addInFlight = (runKey: string, entryId: string): void => {
        let bucket = inFlightByRun.get(runKey);
        if (!bucket) {
            bucket = new Set();
            inFlightByRun.set(runKey, bucket);
        }
        bucket.add(entryId);
    };

    const onEvent = (raw: unknown): void => {
        if (stopped) return;
        const event = raw as LaneEvent;
        switch (event.type) {
            case "message_end":
                if (
                    event.message?.role === "assistant" ||
                    resolveWaitingInteraction(event.message, sessionId)
                ) {
                    lastAssistant = event.message ?? null;
                }
                return;
            case "queue_item_settled": {
                const entryId = event.entryId;
                if (!entryId) return;
                if (event.outcome === "placed") {
                    addInFlight(event.operationId ?? "", entryId);
                    return;
                }
                if (event.outcome === "cancelled" || event.outcome === "aborted") {
                    settle(entryId, { kind: "dropped" });
                }
                return;
            }
            case "run_end": {
                const runKey = event.runId ?? "";
                const done = new Set<string>();
                const keyed = inFlightByRun.get(runKey);
                if (keyed) {
                    for (const id of keyed) done.add(id);
                    inFlightByRun.delete(runKey);
                }
                if (runKey !== "") {
                    const unkeyed = inFlightByRun.get("");
                    if (unkeyed) {
                        for (const id of unkeyed) done.add(id);
                        inFlightByRun.delete("");
                    }
                }
                for (const entryId of done) {
                    if (event.status === "completed") {
                        settle(entryId, { kind: "answered", message: lastAssistant });
                    } else if (event.status === "aborted") {
                        settle(entryId, { kind: "aborted" });
                    } else {
                        settle(entryId, {
                            kind: "failed",
                            message: event.error?.message ?? "run failed",
                        });
                    }
                }
                lastAssistant = null;
                return;
            }
        }
    };

    const onGone = (e: { sessionId: string }): void => {
        if (e.sessionId !== sessionId) return;
        for (const entryId of [...waiters.keys()]) settle(entryId, { kind: "dropped" });
    };

    attached.on("event", onEvent);
    lifecycle.on("session.detached", onGone);
    lifecycle.on("session.deleted", onGone);

    const stop = (): void => {
        if (stopped) return;
        stopped = true;
        attached.off("event", onEvent);
        lifecycle.off("session.detached", onGone);
        lifecycle.off("session.deleted", onGone);
        inFlightByRun.clear();
        settledOutcomes.clear();
        for (const entryId of [...waiters.keys()]) settle(entryId, { kind: "dropped" });
        settledOutcomes.clear();
    };

    return {
        wait(entryId: string): Promise<QueuedOutcome> {
            if (stopped) return Promise.resolve({ kind: "dropped" });
            const cached = settledOutcomes.get(entryId);
            if (cached) {
                settledOutcomes.delete(entryId);
                return Promise.resolve(cached);
            }
            return new Promise<QueuedOutcome>((resolve) => {
                waiters.set(entryId, resolve);
            });
        },
        stop,
    };
}
