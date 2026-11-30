/**
 * Chat UI helpers — translate harness / server event payloads into
 * renderable text and UI models.
 *
 * Deliberately pure: React components import these functions to render
 * messages without depending on any React state.
 *
 * Tightly coupled to the server's SessionHistoryEntry.payload field and
 * to AgentHarness event formats. Notify server / shared when changing.
 */

import type {
    AgentMessage,
    AgentMessageProvenance,
    CheckpointEntry,
    ImageInput,
    MessageAttachment,
    MessageQuoteInput,
    UserMessageSegment,
} from "@taco-ai/protocol";

interface ContentPart {
    type?: string;
    text?: string;
    thinking?: string;
    redacted?: boolean;
}

export interface MessageLike {
    role?: string;
    content?: string | ContentPart[];
    timestamp?: string | number;
    toolName?: string;
    toolCallId?: string;
    isError?: boolean;
    args?: unknown;
    stopReason?: string;
    errorMessage?: string;
    userSegments?: UserMessageSegment[];
    agentProvenance?: AgentMessageProvenance;
}

export function checkpointForMessage(
    checkpoints: readonly CheckpointEntry[],
    messageId: string,
): CheckpointEntry | undefined {
    return checkpoints.find((checkpoint) => checkpoint.anchorEntryId === messageId);
}

/** Sub-event shape inside message_update — protocol doesn't expose this field,
 * so applyEventToMessages treats it as an opaque tagged payload. */
export interface AssistantSubEvent {
    type?: string;
    contentIndex?: number;
    delta?: string;
    content?: string;
    partial?: { content?: Array<{ type?: string; redacted?: boolean }> };
}

/** One item of a queue_update event's `queues` list — pi LaneQueuedItem,
 * message-kind entries only (custom write entries carry no message). */
export interface QueuedMessageLike {
    entryId?: string;
    kind?: string;
    message?: MessageLike;
}

/**
 * Discriminated union of session events the UI consumes.
 *
 * Each branch declares the fields the renderer actually reads, so the type
 * system enforces per-branch invariants instead of requiring runtime casts
 * downstream. `assistantMessageEvent` lives on `message_update` (not on
 * `ev.message`) — the harness emits it as a sibling field; reading from the
 * wrong place silently breaks streaming dedup. See applyEventToMessages
 * header for the wire detail.
 */
export type SessionEventLike =
    | {
          type: "message_start";
          message?: MessageLike & { role: "assistant" };
      }
    | {
          type: "message_update";
          message?: MessageLike & { role: "assistant" };
          /** Streamed sub-event (text_delta / thinking_* / toolcall_*) — sibling of `message`, not under it. */
          assistantMessageEvent?: AssistantSubEvent;
      }
    | {
          type: "message_end";
          message?: MessageLike;
      }
    | {
          type: "tool_start";
          toolCallId?: string;
          toolName?: string;
          args?: unknown;
      }
    | {
          type: "tool_update";
          toolCallId?: string;
          /**
           * pi's partial is an `AgentToolResult` — the same `{ content, details }`
           * shape `tool_end.result` carries. Typed like `result` below (rather
           * than `unknown`) so the update handler can read `details` without a
           * cast; a bare string is still tolerated for older frames.
           */
          partialResult?:
              | string
              | {
                    content?: Array<{ type?: string; text?: string }>;
                    details?: unknown;
                };
      }
    | {
          type: "tool_end";
          toolCallId?: string;
          toolName?: string;
          args?: unknown;
          partialResult?: unknown;
          result?: {
              content?: Array<{ type?: string; text?: string }>;
              details?: unknown;
          };
          isError?: boolean;
      }
    | { type: "turn_end" }
    | { type: "run_start" }
    | {
          type: "run_end";
          status?: "completed" | "aborted" | "failed";
      }
    | {
          type: "queue_update";
          /** Flat LaneQueuedItem list (pi QueueSnapshot): steer/followUp/nextRun inbox items. */
          queues?: QueuedMessageLike[];
      }
    | {
          type: "operation_abort";
          queuePreserved?: true;
          /** Messages drained from the queues by the abort (pi reports them, clients use them to restore drafts). */
          steer?: MessageLike[];
          followUp?: MessageLike[];
      }
    | { type: "navigation_start" }
    | { type: "navigation_end" };

/** Shape of session.event.params from server push. */
export interface SessionEventParams {
    event?: SessionEventLike;
}

/** Display long paths in a shortened form (avoid widening the sidebar). */
export function shortPath(p: string): string {
    if (p.length < 24) return p;
    return `…${p.slice(-22)}`;
}

/** Render a harness AgentMessage to plain text (for chat rows). */
export function textFromMessage(m: MessageLike | undefined): string {
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
        return m.content
            .filter((c) => c?.type === "text")
            .map((c) => c.text ?? "")
            .join("\n");
    }
    return JSON.stringify(m);
}

/** Max length of a folded result echoed into a single-line tool row. */
const TOOL_RESULT_LINE_MAX = 240;

/**
 * Fold a `string` or a text-part array into one string. Returns undefined when
 * the value is neither — callers decide whether that means "" or a JSON dump.
 * Empty text parts are dropped so they don't contribute blank join lines.
 */
function foldTextParts(content: unknown): string | undefined {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return undefined;
    const lines: string[] = [];
    for (const c of content) {
        if (!c || typeof c !== "object") continue;
        const { type, text } = c as { type?: unknown; text?: unknown };
        if (type === "text" && typeof text === "string" && text.length > 0) lines.push(text);
    }
    return lines.join("\n");
}

/**
 * Fold any content value (string / text parts / arbitrary object) into a
 * readable single string, falling back to JSON for objects we don't understand.
 */
export function foldContent(value: unknown): string {
    if (!value) return "";
    const folded = foldTextParts(value);
    if (folded !== undefined) return folded;
    try {
        return JSON.stringify(value);
    } catch {
        return "";
    }
}

/**
 * Fold a tool result, which may arrive either as a bare value or wrapped as
 * `{ content: Part[] }` (the tool_end shape). The unwrap is the only
 * thing this adds over foldContent.
 */
export function stringifyResult(r: unknown): string {
    if (!r) return "";
    const wrapped = (r as { content?: unknown }).content;
    return foldContent(Array.isArray(wrapped) ? wrapped : r);
}

/** Single-line text for the fallback tool row (✗ name (error): ... / ✓ name: ...).
 *  `text` is already folded — pass stringifyResult(result) for a live event. */
export function toolResultLine(name: string, isError: boolean, text: string): string {
    const trimmed =
        text.length > TOOL_RESULT_LINE_MAX ? `${text.slice(0, TOOL_RESULT_LINE_MAX)}…` : text;
    const suffix = trimmed ? `: ${trimmed}` : "";
    return isError ? `✗ ${name} (error)${suffix}` : `✓ ${name}${suffix}`;
}

// ────────────────────────────────────────────────────────────────────
// New UI model: tool calls merged into the assistant message.
// ────────────────────────────────────────────────────────────────────

export type ToolCallStatus = "running" | "ok" | "error";

export interface UiToolCall {
    /** Link id: ToolCall.id === ToolResultMessage.toolCallId. */
    id: string;
    name: string;
    args: unknown;
    status: ToolCallStatus;
    /** Filled on completion; during `running` it's the stringified partialResult. */
    resultText?: string;
    /**
     * Tool-specific structured details (passed through from
     * tool_end.result.details on the server). Shape is per tool — the edit tool
     * writes { diff, patch, firstChangedLine }, askUser writes { questions },
     * the subagent tools write { subSessionId, status }. The front-end parses by
     * tool.name. `stringifyResult` does not read this field — `resultText`
     * and `details` are complementary.
     */
    details?: unknown;
}

/** Child topology tools. chatToAgent sends messages and is not a child topology event. */
export const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["agent"]);

/** The subagent outcome is authoritative when the generic harness flag is stale. */
export function toolResultIsError(
    toolName: string,
    isError: boolean | undefined,
    details: unknown,
): boolean {
    if (isError === true) return true;
    return (
        (AGENT_TOOL_NAMES.has(toolName) || toolName === "chatToAgent") &&
        typeof details === "object" &&
        details !== null &&
        (details as { status?: unknown }).status === "error"
    );
}

/**
 * True when an agent tool call's details mark a background launch receipt
 * (`AgentToolDetails.status === "launched"`) rather than a finished run.
 * Duck-typed on purpose: `details` crosses the wire untyped.
 */
export function isBackgroundLaunchDetails(details: unknown): boolean {
    return (
        typeof details === "object" &&
        details !== null &&
        (details as { status?: unknown }).status === "launched"
    );
}

export interface UiThinkingBlock {
    /** Accumulated thinking text. */
    thinking: string;
    /**
     * Wall-clock ms at thinking_start. 0 when the block was reconstructed from
     * persisted session history and the exact start time is unknown — kept as
     * a number (not undefined) so renderers can rely on a finite value.
     */
    startedAt?: number;
    /**
     * Wall-clock ms at thinking_end. 0 for historical blocks (exact end
     * unknown); left unset while the block is still streaming.
     */
    endedAt?: number;
    /** True when this block was reconstructed from persisted session history. */
    isHistorical?: boolean;
    /** Safety-filter flag; when true the renderer shows "Thinking (redacted)" instead of the body. */
    redacted?: boolean;
    /**
     * Bumped each time the block transitions streaming → complete. Lets the
     * renderer reset its collapse state on completion (streaming blocks stay
     * open, completed blocks auto-collapse) without a derived-state effect.
     */
    completedCount?: number;
}

export type UiMessage =
    | {
          id: string;
          kind: "user";
          text: string;
          ts: number;
          images?: ImageInput[];
          /** Files sent with the message; rendered as chips under the text. */
          attachments?: MessageAttachment[];
          userSegments?: UserMessageSegment[];
          agentProvenance?: AgentMessageProvenance;
      }
    | {
          id: string;
          kind: "assistant";
          text: string;
          ts: number;
          tools: UiToolCall[];
          /** Thinking blocks in arrival order; may be empty (models without thinking). */
          thinking: UiThinkingBlock[];
      }
    | { id: string; kind: "tool"; text: string; ts: number } // orphan toolResult fallback render (no matching ToolCall)
    | {
          id: string;
          kind: "system";
          text: string;
          ts: number;
          failureKind?: "modelConnection";
      };

/**
 * One steering-queue row shown above the composer while a run is in flight.
 *
 * Rows come from two places. Server rows are keyed by the lane's `entryId` and
 * are replaced wholesale by every `queue_update`. Optimistic rows are local
 * placeholders shown while the enqueue RPC is in flight; they carry a synthetic
 * id and are retired when that RPC settles, never by the server list — pi emits
 * `queue_update` before the RPC response, so a server row for a given message
 * generally arrives while its own optimistic row is still pending.
 */
export interface QueuedUiItem {
    /** Server entryId, or `optimistic-queued-*` while the enqueue is in flight. */
    id: string;
    kind: "steer" | "followUp" | "nextRun";
    text: string;
    /** True only for local placeholders; server rows omit it. */
    optimistic?: boolean;
}

const QUEUED_UI_KINDS = new Set(["steer", "followUp", "nextRun"]);

/** Preview text for a queued steer/followUp row when author text is empty (quote-only). */
export function formatQueuedText(
    text: string,
    quotes?: readonly { text?: string; name?: string }[],
): string {
    const trimmed = text.trim();
    if (trimmed) return trimmed;
    const first = quotes?.find((q) => (q.text || q.name)?.trim());
    const preview = (first?.text || first?.name || "").replace(/\s+/g, " ").trim();
    return preview ? `> ${preview}` : "";
}

/**
 * Resolve a quoted message's index in `messages`.
 * Live pushes assign `live-user-<ts>` / `live-asst-<ts>` ids, whereas reloading
 * history from JSONL assigns entry UUIDs; fall back to kind + timestamp when an
 * exact id match is no longer present.
 */
export function findQuotedMessageIndex(messages: readonly UiMessage[], messageId: string): number {
    const exact = messages.findIndex((item) => item.id === messageId);
    if (exact >= 0) return exact;
    const liveMatch = /^live-(user|asst)-(\d+)$/.exec(messageId);
    if (!liveMatch) return -1;
    const kind = liveMatch[1] === "user" ? "user" : "assistant";
    const ts = Number(liveMatch[2]);
    if (!Number.isFinite(ts)) return -1;
    return messages.findIndex((item) => item.kind === kind && item.ts === ts);
}

/**
 * Convert a queue_update payload's `queues` list into renderable rows.
 *
 * Dropped: custom write entries (internal lane traffic, no message) and any
 * entry without an `entryId`. pi always sets one; a row without it could not be
 * cancelled, so rendering a dead cancel button is worse than omitting the row.
 */
export function queuedItemsFromEvent(ev: { queues?: QueuedMessageLike[] }): QueuedUiItem[] {
    if (!Array.isArray(ev.queues)) return [];
    const out: QueuedUiItem[] = [];
    for (const item of ev.queues) {
        if (!item || typeof item !== "object") continue;
        if (!item.kind || !QUEUED_UI_KINDS.has(item.kind)) continue;
        if (!item.message || !item.entryId) continue;
        const segments = extractUserSegments(item.message.userSegments);
        const quotes = segments?.filter((s) => s.type === "quote");
        out.push({
            id: item.entryId,
            kind: item.kind as QueuedUiItem["kind"],
            text: formatQueuedText(textFromMessage(item.message), quotes),
        });
    }
    return out;
}

/** History-entry shape (inferred from SessionHistoryEntry). */
export interface HistoryEntryLike {
    id?: unknown;
    type?: string;
    payload?: unknown;
    timestamp?: string | number;
}

/**
 * Parse an entry timestamp into epoch millis, falling back to `whenMissing`.
 *
 * Both wire shapes are accepted: `session.history` sends an ISO string, but the
 * harness stores epoch millis and the type has always allowed either. Handling
 * only one silently substitutes the current time for the other, which stamps
 * every history row with "now" — ordering and the rendered clock both go wrong,
 * and nothing errors.
 */
export function parseEntryTimestamp(
    value: string | number | undefined,
    whenMissing: number,
): number {
    if (typeof value === "number") return Number.isFinite(value) ? value : whenMissing;
    if (typeof value === "string") {
        const parsed = new Date(value).getTime();
        if (!Number.isNaN(parsed)) return parsed;
    }
    return whenMissing;
}

/**
 * Argument names conventional enough to summarise without knowing the tool.
 * Probed in order; the first non-empty string wins.
 */
const KNOWN_ARG_FIELDS = ["path", "file_path", "filePath", "command"] as const;

/**
 * Whether the message at `index` is the last one in its turn.
 *
 * "Turn" = a user prompt and the assistant chain it triggers. user messages and
 * the final assistant in each chain both qualify; middle-of-chain assistant
 * messages and orphan tool / system rows do not — those never reach a visible
 * end-of-turn by themselves.
 *
 * Used to decide where a message-meta row (timestamp + copy button) belongs.
 * The row also requires the turn to have actually finished — see
 * `isTurnInProgress` for the "still running" half of that check.
 */
export function isLastInTurn(messages: UiMessage[], index: number): boolean {
    const m = messages[index];
    if (!m) return false;
    if (m.kind === "system" || m.kind === "tool") return false;
    const next = messages[index + 1];
    // user messages are always the tail of their chain (user rows do not
    // stack, so the next row is always assistant or end-of-list). assistant
    // messages are only last when the chain ends here.
    if (m.kind === "user") return true;
    return !next || next.kind === "user";
}

/**
 * Whether the turn containing `messages[index]` is still in flight.
 *
 * Combines three signals:
 *   - any running tool card on an assistant bubble (covers shell / agent)
 *   - any askUser / planExit card whose `details.waiting === true` — live
 *     path flips status to "ok" on the first tool_end but the card is still
 *     waiting for user input, so status alone misses it
 *   - the session-wide busy flag (covers the pure-text case where the model
 *     is streaming without any tool)
 *
 * `sessionBusy` defaults to false so the helper stays usable without a
 * caller that knows the session lifecycle. It only applies to the last turn
 * (no user message after `index`): a running session can only be producing
 * that one, and letting it reach settled turns flipped every historical
 * message's props on each run start/end, defeating Message's memo.
 */
export function isTurnInProgress(
    messages: UiMessage[],
    index: number,
    sessionBusy = false,
): boolean {
    const m = messages[index];
    if (m?.kind !== "assistant") return false;
    for (const t of m.tools) {
        if (t.status === "running") return true;
        if ((t.name === "askUser" || t.name === "planExit") && t.details !== undefined) {
            const waiting = (t.details as { waiting?: unknown }).waiting;
            if (waiting === true) return true;
        }
    }
    if (!sessionBusy) return false;
    for (let i = index + 1; i < messages.length; i++) {
        if (messages[i]?.kind === "user") return false;
    }
    return true;
}

/**
 * The last turn start (user message index) at or before `target`, or 0 when
 * there is none.
 *
 * A render window that begins only at such an index never separates a turn's
 * assistant and tool rows from the prompt that started them. 0 also covers
 * rows that precede the first user message.
 */
export function turnStartAtOrBefore(messages: readonly UiMessage[], target: number): number {
    for (let i = Math.min(target, messages.length - 1); i > 0; i--) {
        if (messages[i]?.kind === "user") return i;
    }
    return 0;
}

/**
 * Derive a one-line summary from `args` for a card header, or "" when the
 * arguments carry no conventional field.
 *
 * Returning "" leaves the header as just the tool name. There is deliberately
 * no JSON fallback: the exact arguments belong in the card's raw-args
 * disclosure, not spread across the one line meant to be scannable.
 */
export function summarizeKnownArgFields(args: unknown): string {
    if (!args || typeof args !== "object") return "";
    const a = args as Record<string, unknown>;
    for (const k of KNOWN_ARG_FIELDS) {
        const v = a[k];
        if (typeof v === "string" && v.length > 0) {
            // Path-like tools show the short path; command-like tools show the command verbatim.
            if (k === "command") return v.length > 80 ? `${v.slice(0, 80)}…` : v;
            return shortPath(v);
        }
    }
    return "";
}

/**
 * Convert session.history entries to UiMessage list for the UI — tool calls
 * and their results are merged into the parent assistant message.
 *
 * Single pass over entries; payload is expected to be an AgentMessage.
 * Three roles:
 *   user: text row
 *   assistant: text + 0..N tool-call cards (status starts as `running`)
 *   toolResult: locate the most recent assistant carrying the matching tool and
 *               set status / resultText.
 */
export function historyToUiMessages(
    entries: HistoryEntryLike[] | undefined,
    opts?: HistoryToUiMessagesOpts,
): UiMessage[] {
    const out: UiMessage[] = [];
    const seenEntryIds = new Set<string>();

    for (const e of entries ?? []) {
        if (e?.type !== "message") continue;
        const m = e.payload as AgentMessage | undefined;
        if (!m || typeof m !== "object") continue;
        const entryId = String(e.id ?? "");
        if (entryId && seenEntryIds.has(entryId)) continue;
        if (entryId) seenEntryIds.add(entryId);

        // The entry is persisted after generation; its timestamp differs from the live message.
        const ts = parseEntryTimestamp(
            (m as MessageLike).timestamp,
            parseEntryTimestamp(e.timestamp, Date.now()),
        );
        // Pull role out of AgentMessage — AgentMessage is the union
        // Message | CustomAgentMessages[...]; we only need
        // user / assistant / toolResult here. Structural check, not a named
        // import, since the union isn't worth pinning.
        const role = (m as { role?: string }).role;
        const content = (m as { content?: unknown }).content;

        if (role === "user") {
            out.push({
                id: entryId || `user-${ts}`,
                kind: "user",
                ts,
                ...userMessageFields(m as MessageLike),
            });
        } else if (role === "assistant") {
            const { text, tools, thinking } = splitAssistantContent(content);
            const id = entryId || `assistant-${ts}`;
            const bubble: UiMessage = { id, kind: "assistant", text, ts, tools, thinking };
            const failure = assistantFailureText(m as { stopReason?: string });
            const stopReason = (m as { stopReason?: string }).stopReason;
            // Failed / aborted turns are persisted for the transcript; without
            // this a reload resurrects them as empty bubbles.
            const failed = failure !== null || stopReason === "aborted";
            if (!(failed && isEmptyAssistant(bubble))) out.push(bubble);
            if (failure !== null) {
                out.splice(0, out.length, ...appendAssistantError(out, failure, ts));
            }
        } else if (role === "toolResult") {
            const tm = m as {
                toolCallId: string;
                toolName?: string;
                content?: unknown;
                isError?: boolean;
                details?: unknown;
            };
            const assistant = findLastAssistant(out, tm.toolCallId);
            const resultText = foldContent(tm.content);
            if (assistant) {
                const t = assistant.tools.find((x) => x.id === tm.toolCallId);
                if (t) {
                    t.status = toolResultIsError(tm.toolName ?? "tool", tm.isError, tm.details)
                        ? "error"
                        : "ok";
                    t.resultText = resultText;
                    // Structured `details` aligns with the live path (applyEventToMessages) —
                    // askUser's questions / edit's lines etc. are parsed by tool.name.
                    // Without this, on history replay askUser cards lose their
                    // questions and render as empty frames.
                    if (tm.details !== undefined) t.details = tm.details;
                } else {
                    // Orphan toolResult (no matching ToolCall): render as a standalone tool row.
                    out.push({
                        id: entryId || `tool-result-${ts}`,
                        kind: "tool",
                        text: toolResultLine(
                            tm.toolName ?? "tool",
                            tm.isError ?? false,
                            resultText,
                        ),
                        ts,
                    });
                }
            } else {
                out.push({
                    id: entryId || `tool-result-${ts}`,
                    kind: "tool",
                    text: toolResultLine(
                        tm.toolName ?? "tool",
                        toolResultIsError(tm.toolName ?? "tool", tm.isError, tm.details),
                        resultText,
                    ),
                    ts,
                });
            }
        }
    }
    expireUnresolvedToolCalls(out, opts?.inFlightAgentToolCallIds);
    return out;
}

export interface HistoryToUiMessagesOpts {
    /**
     * parentToolCallIds whose subagent the sidecar reports as running right now
     * (from `session.attach`). Long-running tool cards not listed here are
     * orphans and get expired; listed ones stay "running".
     *
     * Omit when liveness is unknown (older sidecar, or a read not paired with an
     * attach) — long-running cards are then all left "running", the pre-existing
     * conservative behaviour.
     */
    inFlightAgentToolCallIds?: readonly string[];
}

/**
 * Tools that may wait for child execution before returning, including awaited
 * messages. Their toolResult can trail the assistant message by minutes, so its absence
 * from a history read carries no information about whether they are still alive.
 */
const LONG_RUNNING_TOOLS = new Set(["agent", "chatToAgent", "skill"]);

/**
 * History replay seeds every toolCall as "running" and only the matching
 * toolResult flips it to ok/error. A toolCall with no toolResult means the
 * sidecar died mid-execution (killed while awaiting command approval, crash,
 * workspace disposed) — that turn went with the process, so no result will
 * ever arrive. Leaving it "running" shows a spinner that never resolves.
 *
 * That inference is immediate for tools whose result lands on disk in the same
 * breath as the assistant message. `agent` / `skill` spawn a child session and
 * report minutes later, so absence of their toolResult carries no information on
 * its own — a mid-turn read of a live subagent looks identical to one whose
 * process is gone. `inFlightAgentToolCallIds` is what separates the two: the
 * sidecar reports it from process memory, so a card missing from it has no run
 * behind it any more. Without that list the long-running cards are left
 * "running", since guessing would flip live subagents to error.
 */
function expireUnresolvedToolCalls(
    messages: UiMessage[],
    inFlightAgentToolCallIds: readonly string[] | undefined,
): void {
    const inFlight = inFlightAgentToolCallIds ? new Set(inFlightAgentToolCallIds) : undefined;
    for (const m of messages) {
        if (m.kind !== "assistant") continue;
        for (const tool of m.tools) {
            if (tool.status !== "running") continue;
            // askUser / planExit legitimately stay "running" while waiting for
            // a user answer — their toolResult carries waiting:true and may
            // never arrive on history replay if the user closed the app mid-
            // question. Those are NOT sidecar crashes; skip them so the card
            // keeps its input UI instead of being force-marked error.
            if (tool.name === "askUser" || tool.name === "planExit") {
                const waiting = (tool.details as { waiting?: unknown } | undefined)?.waiting;
                if (waiting === true) continue;
            }
            if (LONG_RUNNING_TOOLS.has(tool.name)) {
                // Liveness unknown, or the run is still listed → keep the spinner.
                // Guessing here would flip a live subagent card to error.
                if (!inFlight || inFlight.has(tool.id)) continue;
                // Not listed → whatever run owned this card is gone. Kept distinct
                // from the crash case below: an ordinary app restart lands here too,
                // and there is no process of its own to report an exit code for.
                // Spread rather than replace for consistency with that branch, but on
                // this path `details` is undefined in practice: it is only ever assigned
                // from a matching toolResult, and an orphan by definition has none. (The
                // `SUBAGENT_SPAWNED` backfill that writes `details.subSessionId` acts on
                // the reducer's live message objects — these are built fresh from the
                // JSONL and expired before they ever reach the reducer.)
                tool.status = "error";
                tool.details = {
                    ...((tool.details ?? {}) as object),
                    reason: "subagent_orphaned",
                    interrupted: true,
                };
                continue;
            }
            tool.status = "error";
            tool.details = {
                ...((tool.details ?? {}) as object),
                reason: "sidecar_restarted",
                exitCode: -1,
                interrupted: false,
            };
        }
    }
}

/** Split an AssistantMessage.content into text + toolCall + thinking lists (tolerates missing / non-array content). */
function splitAssistantContent(content: unknown): {
    text: string;
    tools: UiToolCall[];
    thinking: UiThinkingBlock[];
} {
    const textParts: string[] = [];
    const tools: UiToolCall[] = [];
    const thinking: UiThinkingBlock[] = [];
    if (!Array.isArray(content)) return { text: "", tools, thinking };

    for (let i = 0; i < content.length; i++) {
        const part = content[i];
        if (!part || typeof part !== "object") continue;
        const p = part as { type?: string };
        if (p.type === "text") {
            const txt = (part as { text?: unknown }).text;
            if (typeof txt === "string" && txt.length > 0) textParts.push(txt);
        } else if (p.type === "toolCall") {
            const tc = part as { id: string; name: string; arguments?: unknown };
            tools.push({ id: tc.id, name: tc.name, args: tc.arguments, status: "running" });
        } else if (p.type === "thinking") {
            const t = part as { thinking?: unknown; redacted?: boolean };
            // Historical blocks (replayed from session.jsonl) use 0 for
            // startedAt / endedAt — exact wall-clock ms is unknown; see
            // UiThinkingBlock doc.
            thinking.push({
                thinking: typeof t.thinking === "string" ? t.thinking : "",
                startedAt: 0,
                endedAt: 0,
                isHistorical: true,
                redacted: t.redacted || undefined,
            });
        }
    }
    return { text: textParts.join("\n"), tools, thinking };
}

/**
 * Find askUser / planExit toolCallIds still awaiting user input from
 * hydrated history.
 *
 * Criterion: the last message is an assistant whose tools contain a name in
 * {askUser, planExit} with details.waiting===true. We only inspect the tail —
 * already-answered tools have a newer assistant message after them and
 * won't be the tail, so they can't be misread as pending. The returned ids
 * are used by ATTACH to restore askUserPending so that history-rehydrated
 * askUser / planExit cards behave like the live path on submit.
 */
export function findPendingAskUserIds(messages: UiMessage[]): string[] {
    const last = messages[messages.length - 1];
    if (last?.kind !== "assistant") return [];
    const ids: string[] = [];
    for (const t of last.tools) {
        if (t.name !== "askUser" && t.name !== "planExit") continue;
        const waiting = (t.details as { waiting?: unknown } | undefined)?.waiting;
        if (waiting === true) ids.push(t.id);
    }
    return ids;
}

/** One-shot extract text + thinking from a final AssistantMessage snapshot — used by message_end's error-path fallback. */
export function extractAssistantTextAndThinking(m: AgentMessage | undefined): {
    text: string;
    thinking: UiThinkingBlock[];
} {
    if (!m || (m as { role?: string }).role !== "assistant") {
        return { text: "", thinking: [] };
    }
    const { text, thinking } = splitAssistantContent((m as { content?: unknown }).content);
    return { text, thinking };
}

const ASSISTANT_ERROR_ROW_PREFIX = "asst-err-";

/** Error text for a failed assistant turn; null when the turn did not fail. */
export function assistantFailureText(
    m: { stopReason?: string; errorMessage?: string } | undefined,
): string | null {
    if (m?.stopReason !== "error") return null;
    return m.errorMessage || "Assistant request failed";
}

/** An assistant bubble with nothing to render. */
export function isEmptyAssistant(m: UiMessage): boolean {
    return m.kind === "assistant" && !m.text && m.thinking.length === 0 && m.tools.length === 0;
}

/**
 * Append the ⚠ row for a failed assistant attempt. pi retries a failed request
 * inside one run and each attempt ends with its own message_end, with no user
 * row in between — so a trailing error row is replaced instead of stacked.
 */
export function appendAssistantError(messages: UiMessage[], text: string, ts: number): UiMessage[] {
    const row: UiMessage = {
        id: `${ASSISTANT_ERROR_ROW_PREFIX}${ts}`,
        kind: "system",
        text: `⚠ ${text}`,
        ts,
        ...(/\bUND_ERR_SOCKET\b/i.test(text) ? { failureKind: "modelConnection" } : {}),
    };
    const tail = messages[messages.length - 1];
    if (tail?.kind === "system" && tail.id.startsWith(ASSISTANT_ERROR_ROW_PREFIX)) {
        return [...messages.slice(0, -1), row];
    }
    return [...messages, row];
}

/** Keep live events and history/snapshot replay on the same display contract. */
export function userMessageFields(message: MessageLike) {
    const images = extractImageParts(message.content);
    const attachments = extractAttachments(message);
    const userSegments = extractUserSegments(message.userSegments);
    const agentProvenance = extractAgentProvenance(message);
    return {
        text: foldTextParts(message.content) ?? "",
        ...(images.length ? { images } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(userSegments ? { userSegments } : {}),
        ...(agentProvenance ? { agentProvenance } : {}),
    };
}

function readAttachment(raw: unknown): MessageAttachment | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const x = raw as Partial<MessageAttachment>;
    if (typeof x.name !== "string" || typeof x.mimeType !== "string") return undefined;
    return {
        name: x.name,
        mimeType: x.mimeType,
        size: typeof x.size === "number" ? x.size : 0,
        path: typeof x.path === "string" ? x.path : "",
        kind: x.kind === "image" ? "image" : "file",
        ...(typeof x.inlined === "boolean" ? { inlined: x.inlined } : {}),
    };
}

export function extractAttachments(message: unknown): MessageAttachment[] {
    const raw = (message as { attachments?: unknown } | null)?.attachments;
    return Array.isArray(raw) ? raw.flatMap((item) => readAttachment(item) ?? []) : [];
}

/** Build ordered display segments matching the sidecar's `<message_quotes>` layout. */
export function buildOptimisticUserSegments(
    quotes: readonly MessageQuoteInput[] | undefined,
    text: string,
): UserMessageSegment[] | undefined {
    const valid = (quotes ?? []).filter((q) => q.text.trim().length > 0);
    if (valid.length === 0) return undefined;
    const segments: UserMessageSegment[] = valid.map((q) => ({
        type: "quote",
        kind: "text",
        text: q.text,
        ...(q.role ? { role: q.role } : {}),
        ...(q.messageId ? { messageId: q.messageId } : {}),
    }));
    if (text.trim()) segments.push({ type: "text", text });
    return segments;
}

function extractUserSegments(raw: unknown): UserMessageSegment[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const segments: UserMessageSegment[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const { type, kind, text, name, attachment, role, messageId } = item as Record<
            string,
            unknown
        >;
        if (type === "text" && typeof text === "string") segments.push({ type, text });
        if (
            type !== "quote" ||
            typeof kind !== "string" ||
            !["text", "image", "file", "voice", "video"].includes(kind)
        )
            continue;
        const file = readAttachment(attachment);
        segments.push({
            type,
            kind: kind as Extract<UserMessageSegment, { type: "quote" }>["kind"],
            ...(typeof text === "string" ? { text } : {}),
            ...(typeof name === "string" ? { name } : {}),
            ...(file ? { attachment: file } : {}),
            ...(role === "user" || role === "assistant" ? { role } : {}),
            ...(typeof messageId === "string" ? { messageId } : {}),
        });
    }
    return segments;
}

/** Read optional display provenance defensively across the sidecar boundary. */
function extractAgentProvenance(message: unknown): AgentMessageProvenance | undefined {
    const raw = (message as { agentProvenance?: unknown } | null)?.agentProvenance;
    if (!raw || typeof raw !== "object") return undefined;
    const value = raw as Partial<AgentMessageProvenance>;
    if (value.relation !== "parent" && value.relation !== "peer") return undefined;
    return {
        relation: value.relation,
        ...(typeof value.messageId === "string" && value.messageId
            ? { messageId: value.messageId }
            : {}),
        ...(typeof value.senderSessionId === "string" && value.senderSessionId
            ? { senderSessionId: value.senderSessionId }
            : {}),
    };
}

function extractImageParts(content: unknown): ImageInput[] {
    if (!Array.isArray(content)) return [];
    const out: ImageInput[] = [];
    for (const c of content) {
        if (!c || typeof c !== "object") continue;
        const cc = c as { type?: unknown; data?: unknown; mimeType?: unknown };
        if (cc.type !== "image") continue;
        if (typeof cc.data !== "string" || typeof cc.mimeType !== "string") continue;
        out.push({ type: "image", data: cc.data, mimeType: cc.mimeType });
    }
    return out;
}

export function findLastAssistant(
    arr: UiMessage[],
    toolCallId?: string,
): Extract<UiMessage, { kind: "assistant" }> | undefined {
    for (let i = arr.length - 1; i >= 0; i--) {
        const m = arr[i];
        if (
            m.kind === "assistant" &&
            (toolCallId === undefined || m.tools.some((tool) => tool.id === toolCallId))
        )
            return m;
    }
    return undefined;
}
