/**
 * applyEventToMessages — apply a single session event to the messages list.
 *
 * Design notes:
 *  - Pure: doesn't read external state. All dependencies (messages /
 *    suppressedThinking) come in as parameters, so reducers see a snapshot
 *    of state without stale closures.
 *  - Immutability: never mutates the input `messages`; returns a new array
 *    when changed (or the input reference on no-ops).
 *  - No unstable time sources (Date.now, etc.) — callers pass `now` so tests
 *    stay deterministic.
 *  - Messages only: run-lifecycle (run_start / run_end) and queue events
 *    (queue_update / operation_abort) are handled by the reducer itself —
 *    they key per session, so they must also apply to background sessions
 *    whose message stream is dropped by the activeSession guard.
 *
 * `assistantMessageEvent` is a direct field on message_update events
 * (sibling of `message`), NOT under `ev.message`. Reading from the wrong
 * place yields `undefined` and every streaming update on the same message
 * collides on one fingerprint — then dedup swallows them.
 */

import type { AgentMessage, AssistantMessageSubEvent } from "@taco-ai/protocol";
import type { MessageLike, SessionEventLike, UiMessage, UiToolCall } from "./chatUtils.ts";
import {
    appendAssistantError,
    assistantFailureText,
    extractAssistantTextAndThinking,
    findLastAssistant,
    isEmptyAssistant,
    parseEntryTimestamp,
    stringifyResult,
    textFromMessage,
    toolResultIsError,
    toolResultLine,
    userMessageFields,
} from "./chatUtils.ts";

type AssistantMessage = Extract<UiMessage, { kind: "assistant" }>;

// Upsert a tool card in the most recent assistant message's tools[] —
// replace the entry when the same toolCallId comes in.
function upsertTool(tools: UiToolCall[], incoming: UiToolCall): void {
    const idx = tools.findIndex((t) => t.id === incoming.id);
    if (idx >= 0) {
        tools[idx] = { ...tools[idx], ...incoming };
    } else {
        tools.push(incoming);
    }
}

/** Shallow-clone an assistant bubble (text/thinking/tools arrays cloned; element objects are not mutated on the input). */
function cloneAssistant(a: AssistantMessage): AssistantMessage {
    return {
        ...a,
        tools: a.tools.map((t) => ({ ...t })),
        thinking: a.thinking.map((b) => ({ ...b })),
    };
}

/** Clone only the thinking array so streaming thinking updates preserve `tools` reference identity. */
function cloneAssistantThinking(a: AssistantMessage): AssistantMessage {
    return {
        ...a,
        thinking: a.thinking.map((b) => ({ ...b })),
    };
}

export interface ApplyEventOpts {
    /**
     * When the current session's thinking level is `off`, drop streaming
     * thinking_* sub-events so newly-sent prompts don't render their thinking
     * process. Historical thinking blocks (already rendered) stay visible —
     * only the live accumulation is suppressed in mergeEvent; the messages
     * history itself isn't touched.
     */
    suppressedThinking: boolean;
    /** Current wall clock (ms) — used for thinking block startedAt / endedAt and fallback ts. */
    now: number;
}

export interface ApplyEventResult {
    /** Post-event messages list (may share reference with input when nothing changed). */
    messages: UiMessage[];
}

/** Apply a single session event to the messages list. Dispatches to a per-type
 *  handler; event types that don't touch the message list fall through
 *  unchanged. */
export function applyEventToMessages(
    messages: UiMessage[],
    ev: SessionEventLike,
    opts: ApplyEventOpts,
): ApplyEventResult {
    switch (ev.type) {
        case "message_start":
            return handleMessageStart(messages, ev, opts);
        case "message_update":
            return handleMessageUpdate(messages, ev, opts);
        case "message_end":
            return handleMessageEnd(messages, ev, opts);
        case "tool_start":
            return handleToolStart(messages, ev, opts);
        case "tool_update":
            return handleToolUpdate(messages, ev);
        case "tool_end":
            return handleToolEnd(messages, ev, opts);
        default:
            // Everything else (run_start / run_end / turn_end / queue_update /
            // operation_abort / …) doesn't touch the message list.
            return { messages };
    }
}

function handleMessageStart(
    messages: UiMessage[],
    ev: Extract<SessionEventLike, { type: "message_start" }>,
    opts: ApplyEventOpts,
): ApplyEventResult {
    if (ev.message?.role !== "assistant") return { messages };
    const ts = String(ev.message.timestamp ?? opts.now);
    const id = `live-asst-${ts}`;
    if (messages.some((x) => x.id === id)) return { messages };
    return {
        messages: [
            ...messages,
            {
                id,
                kind: "assistant",
                text: "",
                ts: parseEntryTimestamp(ev.message.timestamp, opts.now),
                tools: [],
                thinking: [],
            },
        ],
    };
}

function handleMessageUpdate(
    messages: UiMessage[],
    ev: Extract<SessionEventLike, { type: "message_update" }>,
    opts: ApplyEventOpts,
): ApplyEventResult {
    if (ev.message?.role !== "assistant") return { messages };
    const ts = String(ev.message.timestamp ?? "");
    const targetId = `live-asst-${ts}`;
    const lastIdx = messages.length - 1;
    const last = lastIdx >= 0 ? messages[lastIdx] : undefined;
    const idx =
        last?.kind === "assistant" && last.id === targetId
            ? lastIdx
            : messages.findIndex((x) => x.kind === "assistant" && x.id === targetId);
    if (idx < 0) return { messages };
    const sub: AssistantMessageSubEvent | undefined = ev.assistantMessageEvent;
    if (!sub) return { messages };
    const target = messages[idx];
    if (target?.kind !== "assistant") return { messages };
    let updated: AssistantMessage;
    switch (sub.type) {
        case "text_delta":
            if (!sub.delta) return { messages };
            updated = { ...target, text: target.text + sub.delta };
            break;
        case "thinking_start":
        case "thinking_delta":
        case "thinking_end":
            if (opts.suppressedThinking) return { messages };
            if (sub.type === "thinking_delta") {
                const block = target.thinking[sub.contentIndex ?? 0];
                if (!sub.delta || !block || block.redacted) return { messages };
            }
            updated = cloneAssistantThinking(target);
            applyAssistantThinkingEvent(updated, sub, opts);
            break;
        default:
            // text_start / text_end / start / done / error and toolcall_* events
            // (handled separately via tool_*) do not modify the assistant bubble here.
            return { messages };
    }
    const next = messages.slice();
    next[idx] = updated;
    return { messages: next };
}

function handleMessageEnd(
    messages: UiMessage[],
    ev: Extract<SessionEventLike, { type: "message_end" }>,
    opts: ApplyEventOpts,
): ApplyEventResult {
    const m = ev.message;
    if (!m) return { messages };
    if (m.role === "user") {
        const fields = userMessageFields(m);
        const { agentProvenance, text, attachments = [], images = [] } = fields;
        if (
            agentProvenance?.messageId &&
            messages.some(
                (existing) =>
                    existing.kind === "user" &&
                    existing.agentProvenance?.messageId === agentProvenance.messageId,
            )
        )
            return { messages };
        const id = agentProvenance
            ? `agent-message-${agentProvenance.messageId ?? `${agentProvenance.senderSessionId ?? ""}:${agentProvenance.relation}:${m.timestamp ?? opts.now}`}`
            : `live-user-${m.timestamp ?? opts.now}`;
        if (messages.some((existing) => existing.id === id)) return { messages };
        // Optimistic user message already on screen (from sendPrompt's lazy
        // branch): swap it for the server entry in place — match by text
        // AND images (length + first image's data prefix) so two optimistic
        // entries with the same text but different attachments don't get
        // conflated and lose one set of images. If no optimistic entry
        // matches, append the server entry normally.
        const serverImageSig =
            images.length === 0 ? "" : `${images.length}:${images[0]?.data?.slice(0, 16) ?? ""}`;
        // Files are matched by name list for the same reason: two sends with the
        // same text but different attachments must not swap chips.
        const serverFilesSig = attachments.map((a) => a.name).join("\u0000");
        const quoteSig = (segments: typeof fields.userSegments) =>
            (segments ?? [])
                .filter((s) => s.type === "quote")
                .map(
                    (s) =>
                        `${s.kind}:${s.role ?? ""}:${s.messageId ?? ""}:${s.text ?? ""}:${s.name ?? ""}`,
                )
                .join("\u0000");
        const serverQuoteSig = quoteSig(fields.userSegments);
        const optimisticIdx = messages.findIndex((x) => {
            if (agentProvenance || (x.kind === "user" && x.agentProvenance)) return false;
            if (x.kind !== "user" || !x.id.startsWith("optimistic-user-") || x.text !== text) {
                return false;
            }
            if ((x.attachments ?? []).map((a) => a.name).join("\u0000") !== serverFilesSig) {
                return false;
            }
            if (quoteSig(x.userSegments) !== serverQuoteSig) {
                return false;
            }
            const xImages = x.images ?? [];
            if (xImages.length === 0) return serverImageSig === "";
            const xSig = `${xImages.length}:${xImages[0]?.data?.slice(0, 16) ?? ""}`;
            return xSig === serverImageSig;
        });
        const row: UiMessage = {
            id,
            ...(ev.entryId ? { entryId: ev.entryId } : {}),
            kind: "user",
            ts: parseEntryTimestamp(m.timestamp, opts.now),
            ...fields,
        };
        if (optimisticIdx >= 0) {
            const next = messages.slice();
            next[optimisticIdx] = row;
            return { messages: next };
        }
        return { messages: [...messages, row] };
    }
    if (m.role === "assistant") {
        const ts = String(m.timestamp ?? "no-ts");
        const id = `live-asst-${ts}`;
        const finalId = `final-asst-${ts}`;
        const idx = messages.findIndex(
            (x) => x.kind === "assistant" && (x.id === id || x.id === finalId),
        );
        if (idx < 0) {
            // We narrowed m.role === "assistant" above; the function internally
            // checks role again, so the wider MessageLike is safe here.
            const { text, thinking } = extractAssistantTextAndThinking(m as AgentMessage);
            const bubble: AssistantMessage = {
                id,
                ...(ev.entryId ? { entryId: ev.entryId } : {}),
                kind: "assistant",
                text,
                ts: parseEntryTimestamp(m.timestamp, opts.now),
                tools: [],
                thinking,
                ...(m.stopReason ? { stopReason: m.stopReason } : {}),
            };
            return { messages: settleAssistant(messages, bubble, m, opts.now) };
        }
        const target = messages[idx];
        if (target?.kind !== "assistant") return { messages };
        const cloned = cloneAssistant(target);
        if (ev.entryId) cloned.entryId = ev.entryId;
        if (m.stopReason) cloned.stopReason = m.stopReason;
        cloned.ts = parseEntryTimestamp(m.timestamp, cloned.ts);
        cloned.text = textFromMessage(m);
        for (let i = 0; i < (m.content?.length ?? 0); i++) {
            const c = (m.content as Array<{ type?: string; redacted?: boolean }>)[i];
            const block = cloned.thinking[i];
            if (c?.type === "thinking" && block && c.redacted) {
                block.redacted = true;
                block.thinking = "";
            }
        }
        const settled = settleAssistant(messages.slice(0, idx), cloned, m, opts.now);
        return { messages: [...settled, ...messages.slice(idx + 1)] };
    }
    return { messages };
}

/**
 * Place a finished assistant bubble. A failed turn that produced nothing
 * renders as one ⚠ row instead of an empty bubble — pi emits message_end
 * without message_start when the request fails before connecting, once per
 * retry attempt. An empty aborted turn renders nothing; the user stopped it.
 */
function settleAssistant(
    before: UiMessage[],
    bubble: AssistantMessage,
    m: MessageLike,
    now: number,
): UiMessage[] {
    const failure = assistantFailureText(m);
    const failed = failure !== null || m.stopReason === "aborted";
    const placed = failed && isEmptyAssistant(bubble) ? before : [...before, bubble];
    return failure === null
        ? placed
        : appendAssistantError(placed, failure, parseEntryTimestamp(m.timestamp, now));
}

function handleToolStart(
    messages: UiMessage[],
    ev: Extract<SessionEventLike, { type: "tool_start" }>,
    opts: ApplyEventOpts,
): ApplyEventResult {
    const toolCallId = ev.toolCallId ?? `${opts.now}`;
    const tool: UiToolCall = {
        id: toolCallId,
        name: ev.toolName ?? "tool",
        args: ev.args,
        status: "running",
    };
    const assistant = findLastAssistant(messages);
    if (assistant) {
        const cloned = cloneAssistant(assistant);
        upsertTool(cloned.tools, tool);
        const idx = messages.lastIndexOf(assistant);
        const next = messages.slice();
        next[idx] = cloned;
        return { messages: next };
    }
    return {
        messages: [
            ...messages,
            {
                id: `tool-call-${toolCallId}`,
                kind: "tool",
                text: `▶ ${tool.name}`,
                ts: opts.now,
            },
        ],
    };
}

function handleToolUpdate(
    messages: UiMessage[],
    ev: Extract<SessionEventLike, { type: "tool_update" }>,
): ApplyEventResult {
    const toolCallId = ev.toolCallId ?? "";
    const assistant = findLastAssistant(messages);
    if (!assistant) return { messages };
    const t = assistant.tools.find((x) => x.id === toolCallId);
    if (!t || ev.partialResult === undefined) return { messages };
    const cloned = cloneAssistant(assistant);
    const clonedTool = cloned.tools.find((x) => x.id === toolCallId);
    if (!clonedTool) return { messages };
    clonedTool.resultText = stringifyResult(ev.partialResult);
    // Pass structured `details` through so a *running* card has the fields its
    // view needs (agent's subSessionId makes it openable before the child
    // finishes); leave the previous value alone when an update has none, which
    // is what keeps the id across later turn frames.
    const partial = ev.partialResult;
    if (partial.details !== undefined) {
        const previous = clonedTool.details;
        // Progress frames carry only turns/subSessionId; keep timing written by
        // the spawn/start pushes so the running timer does not reset each turn.
        clonedTool.details =
            typeof previous === "object" &&
            previous !== null &&
            !Array.isArray(previous) &&
            typeof partial.details === "object" &&
            partial.details !== null &&
            !Array.isArray(partial.details)
                ? { ...previous, ...(partial.details as Record<string, unknown>) }
                : partial.details;
    }
    const idx = messages.lastIndexOf(assistant);
    const next = messages.slice();
    next[idx] = cloned;
    return { messages: next };
}

function handleToolEnd(
    messages: UiMessage[],
    ev: Extract<SessionEventLike, { type: "tool_end" }>,
    opts: ApplyEventOpts,
): ApplyEventResult {
    const toolCallId = ev.toolCallId ?? "";
    const name = ev.toolName ?? "tool";
    const assistant = findLastAssistant(messages);
    if (!assistant) {
        return {
            messages: [
                ...messages,
                {
                    id: `tool-result-${toolCallId}`,
                    kind: "tool",
                    text: toolResultLine(name, ev.isError ?? false, stringifyResult(ev.result)),
                    ts: opts.now,
                },
            ],
        };
    }
    const t = assistant.tools.find((x) => x.id === toolCallId);
    if (!t) {
        return {
            messages: [
                ...messages,
                {
                    id: `tool-result-${toolCallId}`,
                    kind: "tool",
                    text: toolResultLine(name, ev.isError ?? false, stringifyResult(ev.result)),
                    ts: opts.now,
                },
            ],
        };
    }
    const cloned = cloneAssistant(assistant);
    const clonedTool = cloned.tools.find((x) => x.id === toolCallId);
    if (!clonedTool) return { messages };
    clonedTool.status = toolResultIsError(name, ev.isError, ev.result?.details) ? "error" : "ok";
    // For tool cards embedded in assistant: store the raw result text (matches
    // the history path) and let the renderer handle truncation. We
    // don't prepend "✓ name:" — that prefix is for fallback rows.
    clonedTool.resultText = stringifyResult(ev.result);
    // Pass through structured `details` — front-end views parse by
    // tool.name (e.g. edit's details.patch for absolute line numbers).
    //
    // askUser / planExit's second tool_end loses fields,
    // so we merge from the previous frame's tool card:
    //   - askUser: drops questions (returned details contain only answers)
    //   - planExit: drops questions + planContent (returned details
    //     contain only `approved`; planContent is intentionally ""
    //     because planExit's second branch skipped readFileSync)
    // Without the merge, the UI falls back to "Waiting for questions…"
    // or an empty plan preview.
    const prevDetails = clonedTool.details as
        | { questions?: unknown; planContent?: unknown; artifact?: unknown }
        | undefined;
    const newDetails = ev.result?.details;
    if (name === "askUser" || name === "planExit") {
        const newObj =
            newDetails && typeof newDetails === "object"
                ? (newDetails as Record<string, unknown>)
                : {};
        const merged: Record<string, unknown> = { ...newObj };
        if (prevDetails?.questions !== undefined) {
            merged.questions = prevDetails.questions;
        }
        if (name === "planExit" && prevDetails?.planContent !== undefined) {
            // planContent: prefer the new value (if a future planExit revision provides
            // it again); otherwise fall back to the previous frame's value.
            if (merged.planContent === undefined || merged.planContent === "") {
                merged.planContent = prevDetails.planContent;
            }
        }
        if (
            name === "planExit" &&
            prevDetails?.artifact !== undefined &&
            merged.artifact === undefined
        ) {
            merged.artifact = prevDetails.artifact;
        }
        clonedTool.details = merged;
    } else {
        clonedTool.details = newDetails;
    }
    const idx = messages.lastIndexOf(assistant);
    const next = messages.slice();
    next[idx] = cloned;
    return { messages: next };
}

/**
 * Apply a single thinking_* sub-event to the assistant bubble. Mutates the
 * bubble in place, so callers MUST pass a cloned copy (see cloneAssistantThinking).
 */
function applyAssistantThinkingEvent(
    assistant: AssistantMessage,
    sub: AssistantMessageSubEvent,
    opts: ApplyEventOpts,
): void {
    if (sub.type === "thinking_start") {
        const idx = sub.contentIndex ?? 0;
        assistant.thinking[idx] = { thinking: "", startedAt: opts.now };
    } else if (sub.type === "thinking_delta") {
        const idx = sub.contentIndex ?? 0;
        const block = assistant.thinking[idx];
        if (block && !block.redacted && sub.delta) block.thinking += sub.delta;
    } else {
        const idx = sub.contentIndex ?? 0;
        const block = assistant.thinking[idx];
        if (block) {
            block.endedAt = opts.now;
            block.completedCount = (block.completedCount ?? 0) + 1;
            block.thinking = sub.content || block.thinking;
            const finalBlock = sub.partial?.content?.[idx];
            if (finalBlock && finalBlock.type === "thinking" && finalBlock.redacted) {
                block.redacted = true;
                block.thinking = "";
            }
        }
    }
}
