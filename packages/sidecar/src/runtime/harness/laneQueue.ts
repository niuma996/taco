/**
 * Lane steering-queue operations — enqueue (steer / followUp) and cancel.
 *
 * Split out of AttachedSession because the enqueue contract is a concern of its
 * own: pi's queue writes are unconditional, so "is there a run to consume this"
 * has to be decided here rather than by the caller.
 */

import { harnessContext } from "../../lib/harnessContext.ts";
import type { AgentLane, ImageContent } from "../pi/types.ts";
import { toHarnessError } from "./harnessErrors.ts";

/**
 * Outcome of a steering enqueue.
 *
 * `idle` is not an error: pi's steer / followUp are pure inbox writes, so with
 * no active run the message would sit unconsumed until the next prompt. The
 * caller falls back to `session.prompt` instead of silently accumulating.
 */
export type SteerEnqueueResult = { mode: "queued"; entryId: string } | { mode: "idle" };

/** Normal-outcome kinds of pi's CancelQueuedResult. */
export type CancelQueuedKind = "cancelled" | "already_consumed" | "not_found";

/** Which queue an enqueue targets — see `enqueueLaneMessage`. */
export type QueueKind = "steer" | "followUp";

/**
 * enqueueLaneMessage — enqueues to lane steer (consumed at tool-batch checkpoints) or followUp (at may-finish boundary). Requires active run (kind==='run', not merely any operation, since compaction occupies lane without consuming queues).
 * Inspect-then-write race (run may end between calls) handled by callers as idle on next attempt.
 */
export async function enqueueLaneMessage(
    lane: AgentLane,
    kind: QueueKind,
    text: string,
    images?: ImageContent[],
    beforeWrite?: () => void,
): Promise<SteerEnqueueResult> {
    // inspectExecution is the public AgentLane API for the live operation
    // (Lane.state is class-internal).
    const info = await lane.inspectExecution(harnessContext);
    if (info.current?.kind !== "run") return { mode: "idle" };
    beforeWrite?.();
    const method = kind === "steer" ? "session.steer" : "session.followUp";
    const result =
        kind === "steer"
            ? await lane.steer(text, images, harnessContext)
            : await lane.followUp(text, images, harnessContext);
    if (!result.ok) throw toHarnessError(method, result.error);
    return { mode: "queued", entryId: result.value.entryId };
}

/** Remove one not-yet-consumed queue entry. "already_consumed" / "not_found" are normal outcomes. */
export async function cancelLaneQueued(
    lane: AgentLane,
    entryId: string,
): Promise<CancelQueuedKind> {
    const result = await lane.cancelQueued(entryId, harnessContext);
    if (!result.ok) throw toHarnessError("session.cancelQueued", result.error);
    return result.value.kind;
}
