/**
 * `session.event` payloads — the harness events the sidecar forwards on the
 * generic session stream.
 *
 * Tool-call events are deliberately absent: `workspacePush` splits pi's
 * `tool_start` / `tool_update` / `tool_end` into the named
 * `session.tool_call_*` pushes before they reach the wire, so a client never
 * sees them here.
 *
 * Clients must ignore a `type` they do not recognize. A later 3.x sidecar may
 * add event types without a major bump, and a client advertising a lower minor
 * is still allowed to connect.
 *
 * The shapes mirror pi's harness events. The sidecar applies two display
 * transforms before forwarding: hidden-tag stripping on user messages, and
 * mirroring pi's `message_update.event` into `assistantMessageEvent`. The
 * original `event` and `frame` fields are not forwarded.
 */

import type { AgentMessage, AssistantMessage, ToolResultMessage, Usage } from "./messages.js";

/** Fields every lane-scoped harness event carries. */
interface LaneEvent {
    /**
     * Lane that produced the event. Absent on the subagent replay path, which
     * re-emits persisted child messages without a lane context.
     */
    lane?: string;
    /** Set when the event replays existing state after a recovery rather than reporting live progress. */
    recovery?: true;
}

/** Classified failure of a run / navigation operation. */
export interface SessionEventOperationError {
    code: string;
    message: string;
    details?: unknown;
}

/** Provider handle for a deferred (still-running) response. */
export interface SessionEventDeferredHandle {
    provider: string;
    modelId: string;
    api: string;
    /** Provider token, such as a response id or batch id plus row id. */
    id: string;
    expiresAt?: number;
    pollAfterMs?: number;
    /** Provider conversion data required to reconstruct the final assistant message. */
    data?: unknown;
}

/** One committed usage row reported by a `usage` event. */
export interface SessionEventUsageRow {
    id: string;
    seq: number;
    usage: Usage;
    entryId?: string;
    adjustment: boolean;
    details?: unknown;
}

/**
 * Streamed sub-event inside `message_update.assistantMessageEvent`
 * (text_delta / thinking_* / toolcall_*). Only the fields the client renders
 * are declared; pi's full `AssistantMessageEvent` union carries a complete
 * partial message per variant, which no consumer reads.
 */
export interface AssistantMessageSubEvent {
    type?: string;
    contentIndex?: number;
    delta?: string;
    content?: string;
    partial?: { content?: Array<{ type?: string; redacted?: boolean }> };
}

/** One item of a lane's queue — shared by `queue_update` and the runtime snapshot. */
export interface SessionRuntimeQueueEntry {
    entryId: string;
    kind: "steer" | "followUp" | "nextRun" | "write";
    message?: AgentMessage;
}

export type SessionEventPayload =
    | (LaneEvent & {
          type: "run_start";
          runId: string;
          startedAt: number;
      })
    | (LaneEvent & {
          type: "run_resume";
          runId: string;
      })
    | (LaneEvent & {
          type: "run_suspend";
          runId: string;
          reason: "deferred";
          deferred: SessionEventDeferredHandle;
          poll: number;
      })
    | (LaneEvent & {
          type: "run_end";
          runId: string;
          fromTipId: string | null;
          tipId: string | null;
          endedAt: number;
          status: "completed" | "aborted" | "failed";
          /** Present iff `status` is `"failed"`. */
          error?: SessionEventOperationError;
      })
    | (LaneEvent & {
          type: "turn_start";
          runId: string;
          turnId: string;
      })
    | (LaneEvent & {
          type: "turn_end";
          runId: string;
          turnId: string;
          message: AssistantMessage;
          toolResults: ToolResultMessage[];
      })
    | (LaneEvent & {
          type: "message_start";
          runId?: string;
          message: AgentMessage;
      })
    | (LaneEvent & {
          type: "message_update";
          runId: string;
          message: AgentMessage;
          /**
           * Streamed sub-event, a sibling of `message` rather than a field on it.
           * The sidecar mirrors pi's `event` into this field, then drops `event`
           * and `frame`. Replay frames, which carry opening snapshots instead of
           * deltas, still render from this field.
           */
          assistantMessageEvent?: AssistantMessageSubEvent;
      })
    | (LaneEvent & {
          type: "message_end";
          runId?: string;
          message: AgentMessage;
          entryId?: string;
      })
    | (LaneEvent & {
          type: "queue_update";
          /** Flat lane queue: steer / followUp / nextRun inbox items plus custom write entries. */
          queues: SessionRuntimeQueueEntry[];
      })
    | (LaneEvent & {
          type: "retry_scheduled";
          runId: string;
          step: string;
          attempt: number;
          maxAttempts: number;
          delayMs: number;
          notBefore: number;
          errorMessage: string;
      })
    | (LaneEvent & {
          type: "retry_start";
          runId: string;
          step: string;
          attempt: number;
      })
    | (LaneEvent & {
          type: "retry_end";
          runId: string;
          step: string;
          attempt: number;
          success: boolean;
          finalError?: string;
      })
    | (LaneEvent & {
          type: "operation_abort";
          operationId: string;
          queuePreserved?: true;
          /** Messages drained from the queues by the abort; clients restore drafts from them. */
          steer: AgentMessage[];
          followUp: AgentMessage[];
      })
    | (LaneEvent & {
          type: "navigation_start";
          runId: string;
          targetId: string | null;
          startedAt: number;
      })
    | (LaneEvent & {
          type: "navigation_end";
          runId: string;
          fromTipId: string | null;
          tipId: string | null;
          endedAt: number;
          status: "completed" | "declined" | "aborted" | "failed";
          /** Present iff `status` is `"failed"`. */
          error?: SessionEventOperationError;
      })
    | {
          type: "usage";
          lane: string;
          row: SessionEventUsageRow;
          totals: Usage;
      };
