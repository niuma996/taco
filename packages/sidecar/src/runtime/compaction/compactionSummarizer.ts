/**
 * Compaction summarizer — taco's enhanced summarization pipeline invoked by
 * `buildPinAwareCompactHook`.
 *
 * Improves on pi's default `compact()` in four concrete ways:
 *   1. Head+tail truncates oversized `toolResult` text blocks within pi's
 *      2,000-char serialization limit so trailing errors survive AND chunk
 *      budgeting matches what `serializeConversation` actually emits.
 *   2. Converts messages via `convertToLlm` before CJK-aware chunk budgeting
 *      so non-`content` messages (`branchSummary`, `bashExecution`, etc.) are
 *      counted accurately and oversized histories split into rolling chunks.
 *   3. Runs split-turn history + turn-prefix summaries in parallel via
 *      `Promise.all`, preserving full telemetry spans and usage breakdowns
 *      (`cacheWrite1h`, `reasoning`).
 *   4. Upgrades prompts (language matching, state-machine pruning of resolved
 *      errors/superseded approaches, explicit protection of negative constraints
 *      and exact identifiers, omit empty sections) and caps reasoning effort on
 *      adaptive-only models so thinking does not burn the output budget.
 */

import type {
    Context as AiContext,
    AssistantMessage,
    Message as LlmMessage,
    SimpleStreamOptions,
    Usage,
} from "@earendil-works/pi-ai";
import type {
    AgentMessage,
    CompactionPreparation,
    CompactResult,
    Context,
    Model,
    Models,
    RetryPolicy,
} from "../pi/types.ts";
import {
    CompactionError,
    contentText,
    convertToLlm,
    err,
    getTelemetryContext,
    ok,
    type Result,
    retryAssistantCall,
    serializeConversation,
    uuidv7,
    withTelemetryContext,
} from "../pi/values.ts";

export const NO_MESSAGES_TO_SUMMARIZE = "No messages to summarize";

/**
 * Maximum chars kept from a single `toolResult` text block during compaction.
 * Matches pi's `serializeConversation` 2,000-char ceiling so our head+tail
 * truncation is preserved verbatim (keeping trailing errors/conclusions) AND
 * chunk budgeting reflects the true serialized size.
 */
export const MAX_TOOL_RESULT_CHARS_FOR_SUMMARY = 2_000;

/** Minimum chunk budget (in CJK-aware estimated tokens) to guarantee forward progress. */
const MIN_CHUNK_BUDGET_TOKENS = 8_000;
/** Fallback chunk budget when the model does not declare a context window. */
const DEFAULT_CHUNK_BUDGET_TOKENS = 60_000;
/** Reserve 40% of the model window for prompts, previous summary, and output headroom. */
const CHUNK_WINDOW_RATIO = 0.6;
/** Estimated tokens per image block for chunk sizing. */
const ESTIMATED_IMAGE_TOKENS = 1_200;

export const SUMMARIZATION_SYSTEM_PROMPT =
    "You are a context summarization assistant. Read the conversation between a user and an AI assistant and produce a high-density structured checkpoint summary.\n\n" +
    "Rules:\n" +
    "- Do NOT continue the conversation or answer user questions.\n" +
    "- Output ONLY the structured summary.\n" +
    "- Write in the primary language of the conversation, keeping file paths, code identifiers, commands, config keys, and verbatim error messages untranslated.";

export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize into a structured context checkpoint for continuing the work.

Use these sections (omit any section that genuinely does not apply — do not invent items or write filler):

## Goal
- What the user is trying to accomplish.

## Constraints & Preferences
- Explicit user requirements, preferences, corrections, and negative constraints ("Do NOT ...", rejected approaches). Preserve these faithfully.

## Progress
- **Done**: Completed tasks, changes, or conclusions.
- **In Progress**: Active unfinished work (if any).
- **Blocked**: Unresolved blockers (if any).

## Key Decisions
- **Decision**: Brief rationale (include why rejected alternatives were dropped if relevant).

## Next Steps
- Ordered concrete next actions (only if work remains).

## Critical Context
- Exact file paths, symbol/function names, commands, config keys, branch names, commit hashes, URLs, IDs, or unresolved error messages needed to continue.

Density rules:
- Summarize conclusions and exact locations; NEVER copy large code blocks or raw tool/log output.
- Fold superseded hypotheses, resolved errors, and intermediate debugging dead-ends into brief outcomes or drop them.
- Keep the summary concise and substantially shorter than the source conversation.`;

export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to merge into the existing summary in <previous-summary>.

Update the structured checkpoint with state-machine semantics:
- CURRENT STATE WINS: Replace outdated status, superseded approaches, and resolved errors/blockers with the latest confirmed state.
- PRUNE OBSOLETE DETAIL: Move completed items from In Progress to Done; fold resolved debugging trials and fixed stack traces into a 1-line outcome or drop them.
- PRESERVE DURABLE FACTS: Keep still-active goals, user corrections and negative constraints ("Do NOT ..."), key decisions, and exact identifiers (file paths, symbol names, commands, config keys, branches, commit hashes, URLs, IDs).
- OMIT EMPTY SECTIONS: Do not force empty sections or invent Next Steps when the task is complete.
- MATCH CONVERSATION LANGUAGE: Write in the primary language of the conversation (keep code/paths/errors untranslated).
- STAY COMPACT: Never copy large code blocks or raw tool logs; prevent summary bloat across repeated compactions.

Use the same section structure (## Goal, ## Constraints & Preferences, ## Progress, ## Key Decisions, ## Next Steps, ## Critical Context — omitting inapplicable sections).`;

export const TURN_PREFIX_SUMMARIZATION_PROMPT = `This is the PREFIX of an in-progress turn whose recent SUFFIX is retained verbatim.

Summarize only what is needed to understand the retained suffix (write in the primary language of the conversation; omit empty sections):

## Original Request
- What the user asked in this turn.

## Early Progress
- Key findings, decisions, and tool outcomes from the prefix (no raw logs).

## Context for Suffix
- Exact paths, identifiers, or state needed to continue from the retained suffix.`;

/**
 * Estimate token count for a string with CJK awareness.
 * ASCII averages ~4 chars/token; non-ASCII (CJK, emoji, etc.) averages ~1.25 tokens/char.
 */
export function estimateCjkAwareStringTokens(text: string): number {
    let ascii = 0;
    let nonAscii = 0;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) < 128) ascii++;
        else nonAscii++;
    }
    return Math.ceil(ascii / 4 + nonAscii * 1.25);
}

/** CJK-aware token estimate for one AgentMessage — used strictly for chunk budgeting. */
export function estimateCjkAwareMessageTokens(message: AgentMessage): number {
    if (message.role === "bashExecution") {
        const m = message as { command?: string; output?: string };
        return estimateCjkAwareStringTokens(`${m.command ?? ""}\n${m.output ?? ""}`);
    }
    if (message.role === "branchSummary" || message.role === "compactionSummary") {
        const m = message as { summary?: string };
        return estimateCjkAwareStringTokens(m.summary ?? "");
    }
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return estimateCjkAwareStringTokens(content);
    if (Array.isArray(content)) {
        let tokens = 0;
        for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string") {
                tokens += estimateCjkAwareStringTokens(b.text);
            } else if (b.type === "thinking" && typeof b.thinking === "string") {
                tokens += estimateCjkAwareStringTokens(b.thinking);
            } else if (b.type === "toolCall") {
                const name = typeof b.name === "string" ? b.name : "";
                let args = "";
                try {
                    args = JSON.stringify(b.arguments) ?? "";
                } catch {
                    args = "";
                }
                tokens += estimateCjkAwareStringTokens(name + args);
            } else if (b.type === "image") {
                tokens += ESTIMATED_IMAGE_TOKENS;
            }
        }
        return tokens;
    }
    return 0;
}

function truncateTextForSummary(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    const probe = `\n\n… [truncated ${text.length} chars] …\n\n`;
    const available = Math.max(0, maxChars - probe.length);
    const headLen = Math.floor(available * 0.65);
    const tailLen = available - headLen;
    const omitted = text.length - headLen - tailLen;
    const marker = `\n\n… [truncated ${omitted} chars] …\n\n`;
    return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(text.length - tailLen) : ""}`;
}

/**
 * Head+tail truncate oversized `toolResult` text blocks within `maxChars`
 * (default 2,000, matching `serializeConversation`'s limit) so both leading
 * context and trailing errors/conclusions survive serialization.
 */
export function truncateOversizedToolResults(
    messages: readonly AgentMessage[],
    maxChars = MAX_TOOL_RESULT_CHARS_FOR_SUMMARY,
): AgentMessage[] {
    return messages.map((msg) => {
        if (msg.role !== "toolResult") return msg;
        const content = (msg as { content?: unknown }).content;
        if (typeof content === "string") {
            if (content.length <= maxChars) return msg;
            return {
                ...msg,
                content: truncateTextForSummary(content, maxChars),
            } as unknown as AgentMessage;
        }
        if (!Array.isArray(content)) return msg;
        // Join total text length across blocks when multiple text blocks exist.
        const totalTextChars = content.reduce(
            (sum, block) =>
                block &&
                typeof block === "object" &&
                (block as { type?: unknown }).type === "text" &&
                typeof (block as { text?: unknown }).text === "string"
                    ? sum + (block as { text: string }).text.length
                    : sum,
            0,
        );
        if (totalTextChars <= maxChars) return msg;
        const combined = content
            .filter(
                (b): b is { type: "text"; text: string } =>
                    Boolean(b) &&
                    typeof b === "object" &&
                    (b as { type?: unknown }).type === "text" &&
                    typeof (b as { text?: unknown }).text === "string",
            )
            .map((b) => b.text)
            .join("\n");
        const nonText = content.filter(
            (b) => !(b && typeof b === "object" && (b as { type?: unknown }).type === "text"),
        );
        return {
            ...msg,
            content: [
                { type: "text", text: truncateTextForSummary(combined, maxChars) },
                ...nonText,
            ],
        } as AgentMessage;
    });
}

/**
 * Split messages into contiguous chunks that each stay within `budgetTokens`
 * based on their actual serialized representation (always keeping at least 1
 * message per chunk so forward progress is guaranteed).
 */
export function splitMessagesIntoChunks(
    messages: readonly AgentMessage[],
    budgetTokens: number,
): AgentMessage[][] {
    if (messages.length === 0) return [];
    const chunks: AgentMessage[][] = [];
    let current: AgentMessage[] = [];
    let currentTokens = 0;
    for (const msg of messages) {
        const llmMsgs = convertToLlm([msg]);
        const serialized = serializeConversation(llmMsgs);
        const msgTokens =
            serialized.length > 0
                ? estimateCjkAwareStringTokens(serialized)
                : estimateCjkAwareMessageTokens(msg);
        if (current.length > 0 && currentTokens + msgTokens > budgetTokens) {
            chunks.push(current);
            current = [msg];
            currentTokens = msgTokens;
        } else {
            current.push(msg);
            currentTokens += msgTokens;
        }
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}

function splitLlmMessagesIntoChunks(
    messages: readonly LlmMessage[],
    budgetTokens: number,
): LlmMessage[][] {
    if (messages.length === 0) return [];
    const chunks: LlmMessage[][] = [];
    let current: LlmMessage[] = [];
    let currentTokens = 0;
    for (const msg of messages) {
        const serialized = serializeConversation([msg]);
        const msgTokens = estimateCjkAwareStringTokens(serialized);
        if (current.length > 0 && currentTokens + msgTokens > budgetTokens) {
            chunks.push(current);
            current = [msg];
            currentTokens = msgTokens;
        } else {
            current.push(msg);
            currentTokens += msgTokens;
        }
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}

/**
 * Explicit reasoning control for compaction summaries:
 * - Non-reasoning models: omit `reasoning`.
 * - Reasoning models that support disabling thinking (`thinkingLevelMap?.off !== null`
 *   and not `forceAdaptiveThinking`): omit `reasoning` so pi-ai disables thinking.
 * - Adaptive-only models (`thinkingLevelMap?.off === null` or `forceAdaptiveThinking`):
 *   pass `"low"` so gateways do not default to deep thinking and exhaust `maxTokens`.
 */
// biome-ignore lint/suspicious/noExplicitAny: pi's Model is generic over its Api.
export function resolveSummaryReasoning(model: Model<any>): "low" | undefined {
    if (!model.reasoning) return undefined;
    const m = model as {
        thinkingLevelMap?: Record<string, unknown>;
        compat?: { forceAdaptiveThinking?: boolean };
    };
    if (m.thinkingLevelMap?.off === null || m.compat?.forceAdaptiveThinking === true) {
        return "low";
    }
    return undefined;
}

/** Merge two provider usage records, preserving `cacheWrite1h` and `reasoning` breakdowns. */
export function addUsage(a: Usage, b: Usage): Usage {
    return {
        input: a.input + b.input,
        output: a.output + b.output,
        cacheRead: a.cacheRead + b.cacheRead,
        cacheWrite: a.cacheWrite + b.cacheWrite,
        ...(a.cacheWrite1h === undefined && b.cacheWrite1h === undefined
            ? {}
            : { cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0) }),
        ...(a.reasoning === undefined && b.reasoning === undefined
            ? {}
            : { reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0) }),
        totalTokens: a.totalTokens + b.totalTokens,
        cost: {
            input: a.cost.input + b.cost.input,
            output: a.cost.output + b.cost.output,
            cacheRead: a.cost.cacheRead + b.cost.cacheRead,
            cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
            total: a.cost.total + b.cost.total,
        },
    };
}

/** Mirror pi-harness's `withModelTelemetry`: wrap the request in a `pi.harness.model_request` span when a recorder is attached. */
async function withModelTelemetry<T>(
    context: Context,
    callback: (requestContext: Context) => Promise<T>,
): Promise<T> {
    const parent = getTelemetryContext(context);
    if (parent === context.telemetry) {
        return callback(context);
    }
    return parent.startSpan({ name: "pi.harness.model_request" }, (span) =>
        callback(withTelemetryContext(span, context)),
    );
}

function formatFileOpsSection(
    readFiles: readonly string[],
    modifiedFiles: readonly string[],
): string {
    let out = "";
    if (readFiles.length > 0) {
        out += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
    }
    if (modifiedFiles.length > 0) {
        out += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
    }
    return out;
}

function computeFileLists(fileOps: CompactionPreparation["fileOps"]): {
    readFiles: string[];
    modifiedFiles: string[];
} {
    const modified = new Set([...fileOps.edited, ...fileOps.written]);
    const readOnly = [...fileOps.read].filter((f) => !modified.has(f)).sort();
    const modifiedFiles = [...modified].sort();
    return { readFiles: readOnly, modifiedFiles };
}

export type SummaryRequester = (
    aiContext: AiContext,
    options: SimpleStreamOptions,
) => Promise<AssistantMessage>;

async function runSingleSummaryRequest(
    promptText: string,
    // biome-ignore lint/suspicious/noExplicitAny: pi's Model is generic over its Api.
    model: Model<any>,
    maxTokens: number,
    requester: SummaryRequester,
    context: Context,
    abortLabel: string,
): Promise<Result<{ text: string; usage: Usage }, CompactionError>> {
    const reasoning = resolveSummaryReasoning(model);
    const response = await withModelTelemetry(context, (requestContext) => {
        const options: SimpleStreamOptions = {
            maxTokens,
            ...(reasoning ? { reasoning } : {}),
            signal: requestContext.abortSignal,
            telemetry: requestContext.telemetry,
            cacheRetention: "none",
            sessionId: uuidv7(),
        };
        return requester(
            {
                systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
                messages: [
                    {
                        role: "user",
                        content: [{ type: "text", text: promptText }],
                        timestamp: Date.now(),
                    },
                ],
            },
            options,
        );
    });
    if (response.stopReason === "aborted") {
        return err(new CompactionError("aborted", response.errorMessage || abortLabel));
    }
    if (response.stopReason === "error") {
        return err(
            new CompactionError(
                "summarization_failed",
                `Summarization failed: ${response.errorMessage || "Unknown error"}`,
            ),
        );
    }
    return ok({ text: contentText(response.content), usage: response.usage });
}

function buildHistoryPrompt(
    llmMessages: readonly LlmMessage[],
    previousSummary: string | undefined,
    customInstructions: string | undefined,
): string {
    const conversationText = serializeConversation([...llmMessages]);
    let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
    if (customInstructions) {
        basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
    }
    let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
    if (previousSummary) {
        promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
    }
    promptText += basePrompt;
    return promptText;
}

async function summarizeHistoryChunks(
    messages: readonly AgentMessage[],
    // biome-ignore lint/suspicious/noExplicitAny: pi's Model is generic over its Api.
    model: Model<any>,
    reserveTokens: number,
    previousSummary: string | undefined,
    customInstructions: string | undefined,
    requester: SummaryRequester,
    context: Context,
): Promise<Result<{ text: string; usage: Usage }, CompactionError>> {
    const maxTokens = Math.min(
        Math.floor(0.8 * reserveTokens),
        model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
    );
    const chunkBudget =
        model.contextWindow > 0
            ? Math.max(
                  MIN_CHUNK_BUDGET_TOKENS,
                  Math.floor(model.contextWindow * CHUNK_WINDOW_RATIO),
              )
            : DEFAULT_CHUNK_BUDGET_TOKENS;

    // Truncate oversized toolResults within pi's 2,000-char limit and convert to
    // LLM messages BEFORE chunking so chunk budgets match actual serialized input
    // (including non-`content` messages like branchSummary / bashExecution).
    const llmMessages = convertToLlm(truncateOversizedToolResults(messages));
    const chunks = splitLlmMessagesIntoChunks(llmMessages, chunkBudget);

    let rollingSummary = previousSummary;
    let totalUsage: Usage | undefined;
    for (const chunk of chunks) {
        const promptText = buildHistoryPrompt(chunk, rollingSummary, customInstructions);
        const res = await runSingleSummaryRequest(
            promptText,
            model,
            maxTokens,
            requester,
            context,
            "Summarization aborted",
        );
        if (!res.ok) return res;
        rollingSummary = res.value.text;
        totalUsage = totalUsage ? addUsage(totalUsage, res.value.usage) : res.value.usage;
    }
    if (rollingSummary === undefined || totalUsage === undefined) {
        return err(new CompactionError("summarization_failed", NO_MESSAGES_TO_SUMMARIZE));
    }
    return ok({ text: rollingSummary, usage: totalUsage });
}

async function summarizeTurnPrefix(
    messages: readonly AgentMessage[],
    // biome-ignore lint/suspicious/noExplicitAny: pi's Model is generic over its Api.
    model: Model<any>,
    reserveTokens: number,
    requester: SummaryRequester,
    context: Context,
): Promise<Result<{ text: string; usage: Usage }, CompactionError>> {
    const maxTokens = Math.min(
        Math.floor(0.5 * reserveTokens),
        model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
    );
    const truncated = truncateOversizedToolResults(messages);
    const conversationText = serializeConversation(convertToLlm([...truncated]));
    const promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
    return runSingleSummaryRequest(
        promptText,
        model,
        maxTokens,
        requester,
        context,
        "Turn prefix summarization aborted",
    );
}

/**
 * Enhanced compaction summarizer with head+tail toolResult truncation, CJK-aware
 * rolling chunking, parallel split-turn summarization, telemetry spans,
 * upgraded prompts, and adaptive-thinking effort capping.
 */
export async function summarizeCompaction(
    preparation: CompactionPreparation,
    models: Models,
    // biome-ignore lint/suspicious/noExplicitAny: pi's Model is generic over its Api.
    model: Model<any>,
    customInstructions: string | undefined,
    retry: RetryPolicy | undefined,
    context: Context,
    requesterOverride?: SummaryRequester,
): Promise<Result<CompactResult, CompactionError>> {
    const requester: SummaryRequester =
        requesterOverride ??
        ((aiContext, options) =>
            retryAssistantCall(
                () => models.completeSimple(model, aiContext, options),
                retry,
                options.signal,
            ));

    const {
        messagesToSummarize,
        turnPrefixMessages,
        retainedTail,
        isSplitTurn,
        tokensBefore,
        previousSummary,
        fileOps,
        settings,
    } = preparation;

    let summary: string;
    let summaryUsage: Usage;

    if (isSplitTurn && turnPrefixMessages.length > 0) {
        if (messagesToSummarize.length > 0) {
            // History and turn-prefix summaries are independent — run in parallel.
            const [historyRes, prefixRes] = await Promise.all([
                summarizeHistoryChunks(
                    messagesToSummarize,
                    model,
                    settings.reserveTokens,
                    previousSummary,
                    customInstructions,
                    requester,
                    context,
                ),
                summarizeTurnPrefix(
                    turnPrefixMessages,
                    model,
                    settings.reserveTokens,
                    requester,
                    context,
                ),
            ]);
            if (!historyRes.ok) return historyRes;
            if (!prefixRes.ok) return prefixRes;
            summary = `${historyRes.value.text}\n\n---\n\n**Turn Context (split turn):**\n\n${prefixRes.value.text}`;
            summaryUsage = addUsage(historyRes.value.usage, prefixRes.value.usage);
        } else {
            const prefixRes = await summarizeTurnPrefix(
                turnPrefixMessages,
                model,
                settings.reserveTokens,
                requester,
                context,
            );
            if (!prefixRes.ok) return prefixRes;
            summary = `No prior history.\n\n---\n\n**Turn Context (split turn):**\n\n${prefixRes.value.text}`;
            summaryUsage = prefixRes.value.usage;
        }
    } else {
        const historyRes = await summarizeHistoryChunks(
            messagesToSummarize,
            model,
            settings.reserveTokens,
            previousSummary,
            customInstructions,
            requester,
            context,
        );
        if (!historyRes.ok) return historyRes;
        summary = historyRes.value.text;
        summaryUsage = historyRes.value.usage;
    }

    const { readFiles, modifiedFiles } = computeFileLists(fileOps);
    summary += formatFileOpsSection(readFiles, modifiedFiles);
    return ok({
        summary,
        tokensBefore,
        usage: summaryUsage,
        retainedTail,
        details: { readFiles, modifiedFiles },
    });
}
