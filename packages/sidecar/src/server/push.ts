/**
 * Push frame serialization — turns internal runtime events into ServerPush frames.
 *
 * Sole responsibility: a single entry point for push-frame construction and
 * id generation, so the server no longer needs to call randomUUID() and
 * assemble ServerPush by hand.
 */

import { randomUUID } from "node:crypto";
import {
    asSessionId,
    asToolCallId,
    type CommandPermissionRequestedParams,
    type PushMethodName,
    PushMethods,
    type ServerPush,
    type ToolCallEndParams,
    type ToolCallStartParams,
    type ToolCallUpdateParams,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { redactUnknown } from "../lib/secretRedaction.ts";

/**
 * Scrub tool-call `args` before pushing to the desktop UI.
 *
 * `args` is forwarded on `tool_start` *before* the tool runs —
 * the outputRedaction hook only sees `tool_result.content`, so a literal
 * key in a bash command would otherwise reach the desktop shell view raw.
 * Delegates to `redactUnknown`, which handles serialization + warn-on-failure.
 * If `args` is not JSON-serializable, `redactUnknown` logs a warning and
 * passes `args` through unchanged.
 */
function redactToolArgs(args: unknown): [unknown, boolean] {
    return redactUnknown(args);
}

/** Options for constructing a workspace/session-dimensioned push */
export interface PushEventOptions {
    method: string;
    workspace: WorkspaceId;
    session?: string;
    seq?: number;
    /** Session type — the client routes main vs subagent session based on this (see ServerPush.sessionKind) */
    sessionKind?: "main" | "subagent";
    params?: unknown;
}

/**
 * Scrub a command permission request before pushing to the desktop UI.
 *
 * Mirrors redactToolArgs: the command string may contain API keys, bearer
 * tokens, or other secrets, so we redact before it reaches the event stream.
 */
export function redactCommandPermissionRequest(
    request: unknown,
): [CommandPermissionRequestedParams, boolean] {
    return redactUnknown(request) as [CommandPermissionRequestedParams, boolean];
}

/** Build a server-side push notification. */
export function makePushFrame<TParams = unknown>(opts: PushEventOptions): ServerPush<TParams> {
    return {
        jsonrpc: "2.0",
        method: opts.method,
        workspace: opts.workspace,
        session: opts.session === undefined ? undefined : asSessionId(opts.session),
        seq: opts.seq,
        sessionKind: opts.sessionKind,
        params: opts.params as TParams,
    };
}

/** Process-level identity: stable for the lifetime of this sidecar process.
 *  Clients treat a change as "daemon replaced" and react accordingly. The
 *  value is generated once at module load and must NOT be regenerated per
 *  connection or per RPC — a fresh value per handshake would make routine
 *  reconnects look like process replacement and reset client-side epochs
 *  spuriously. Reported on every `initialize` response. */
export const SIDECAR_INSTANCE_ID = randomUUID();

/**
 * Mirror pi's `message_update.event` into `assistantMessageEvent`, then drop
 * `event` and `frame`. Replay frames deduplicate deltas covered by opening
 * snapshots and can leave frame-only rendering empty when text_start already
 * contains the provider's text, so clients read the mirrored field only.
 */
export function normalizeMessageUpdate(event: unknown): unknown {
    if (!event || typeof event !== "object") return event;
    const record = event as {
        type?: unknown;
        event?: unknown;
        frame?: unknown;
        assistantMessageEvent?: unknown;
    };
    if (record.type !== "message_update") return event;
    if (!("event" in record) && !("frame" in record)) return event;
    const { event: piEvent, frame: _frame, ...rest } = record;
    if (rest.assistantMessageEvent !== undefined || piEvent === undefined) return rest;
    return { ...rest, assistantMessageEvent: piEvent };
}

/**
 * Splits the three tool-execution HarnessEvent variants from the harness into
 * named push frames. Non-tool events return undefined — the caller falls back
 * to the generic session.event path.
 *
 * Event names are pi 0.85's `tool_start` / `tool_update` / `tool_end` (renamed
 * from the pre-0.85 `tool_execution_*`). Those events carry no timestamp, so
 * the frame is stamped on arrival.
 */
export function toToolCallPush(event: unknown):
    | {
          method: PushMethodName;
          params: ToolCallStartParams | ToolCallUpdateParams | ToolCallEndParams;
      }
    | undefined {
    if (!event || typeof event !== "object") return undefined;
    const e = event as { type?: unknown };
    if (e.type !== "tool_start" && e.type !== "tool_update" && e.type !== "tool_end") {
        return undefined;
    }
    const ee = event as {
        type: "tool_start" | "tool_update" | "tool_end";
        toolCallId: string;
        ts?: number;
        toolName?: string;
        args?: unknown;
        // pi hands the tool's own AgentToolResult through, so a partial has the
        // same `{ content, details }` shape as a final `result`.
        partialResult?: { content?: Array<{ type?: string; text?: string }>; details?: unknown };
        result?: { content?: Array<{ type?: string; text?: string }>; details?: unknown };
        isError?: boolean;
    };
    if (typeof ee.toolCallId !== "string") return undefined;
    const ts = typeof ee.ts === "number" ? ee.ts : Date.now();
    if (ee.type === "tool_start") {
        const [redactedArgs] = redactToolArgs(ee.args);
        return {
            method: PushMethods.ToolCallStart,
            params: {
                ts,
                toolCallId: asToolCallId(ee.toolCallId),
                ...(typeof ee.toolName === "string" && ee.toolName.length > 0
                    ? { toolName: ee.toolName }
                    : {}),
                args: redactedArgs,
            },
        };
    }
    if (ee.type === "tool_update") {
        return {
            method: PushMethods.ToolCallUpdate,
            params: {
                ts,
                toolCallId: asToolCallId(ee.toolCallId),
                partialResult: ee.partialResult,
            },
        };
    }
    return {
        method: PushMethods.ToolCallEnd,
        params: {
            ts,
            toolCallId: asToolCallId(ee.toolCallId),
            ...(typeof ee.toolName === "string" && ee.toolName.length > 0
                ? { toolName: ee.toolName }
                : {}),
            isError: ee.isError === true,
            result: ee.result,
        },
    };
}
