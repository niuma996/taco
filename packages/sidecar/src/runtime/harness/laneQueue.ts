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
 * enqueueLaneMessage — atomically enqueues to lane steer (consumed at tool-batch checkpoints) or followUp (at may-finish boundary) only while a run is active.
 */
export async function enqueueLaneMessage(
    lane: AgentLane,
    kind: QueueKind,
    text: string,
    images?: ImageContent[],
    beforeWrite?: () => void,
): Promise<SteerEnqueueResult> {
    const method = kind === "steer" ? "session.steer" : "session.followUp";
    const result =
        kind === "steer"
            ? await lane.steerIfRunning(text, images, harnessContext)
            : await lane.followUpIfRunning(text, images, harnessContext);
    if (!result.ok) throw toHarnessError(method, result.error);
    if (!result.value.queued) return { mode: "idle" };
    beforeWrite?.();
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
