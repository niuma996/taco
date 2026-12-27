/**
 * Compaction prompt policy and thin wrapper over `@taco-ai/pi-harness`'s `compactWithRequest`.
 */

import type {
    Context as AiContext,
    AssistantMessage,
    SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
    CompactionPreparation,
    CompactionPrompts,
    CompactResult,
    Context,
    Model,
    Models,
    RetryPolicy,
} from "../pi/types.ts";
import {
    CompactionError,
    compactWithRequest,
    err,
    type Result,
    retryAssistantCall,
} from "../pi/values.ts";

export const NO_MESSAGES_TO_SUMMARIZE = "No messages to summarize";

const SUMMARIZATION_SYSTEM_PROMPT =
    "You are a context summarization assistant. Read the conversation between a user and an AI assistant and produce a high-density structured checkpoint summary.\n\n" +
    "Rules:\n" +
    "- Do NOT continue the conversation or answer user questions.\n" +
    "- Output ONLY the structured summary.\n" +
    "- Write in the primary language of the conversation, keeping file paths, code identifiers, commands, config keys, and verbatim error messages untranslated.";

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize into a structured context checkpoint for continuing the work.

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

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to merge into the existing summary in <previous-summary>.

Update the structured checkpoint with state-machine semantics:
- CURRENT STATE WINS: Replace outdated status, superseded approaches, and resolved errors/blockers with the latest confirmed state.
- PRUNE OBSOLETE DETAIL: Move completed items from In Progress to Done; fold resolved debugging trials and fixed stack traces into a 1-line outcome or drop them.
- PRESERVE DURABLE FACTS: Keep still-active goals, user corrections and negative constraints ("Do NOT ..."), key decisions, and exact identifiers (file paths, symbol names, commands, config keys, branches, commit hashes, URLs, IDs).
- OMIT EMPTY SECTIONS: Do not force empty sections or invent Next Steps when the task is complete.
- MATCH CONVERSATION LANGUAGE: Write in the primary language of the conversation (keep code/paths/errors untranslated).
- STAY COMPACT: Never copy large code blocks or raw tool logs; prevent summary bloat across repeated compactions.

Use the same section structure (## Goal, ## Constraints & Preferences, ## Progress, ## Key Decisions, ## Next Steps, ## Critical Context — omitting inapplicable sections).`;

const TURN_PREFIX_SUMMARIZATION_PROMPT = `This is the PREFIX of an in-progress turn whose recent SUFFIX is retained verbatim.

Summarize only what is needed to understand the retained suffix (write in the primary language of the conversation; omit empty sections):

## Original Request
- What the user asked in this turn.

## Early Progress
- Key findings, decisions, and tool outcomes from the prefix (no raw logs).

## Context for Suffix
- Exact paths, identifiers, or state needed to continue from the retained suffix.`;

export const TACO_COMPACTION_PROMPTS: CompactionPrompts = {
    systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
    summarizationPrompt: SUMMARIZATION_PROMPT,
    updateSummarizationPrompt: UPDATE_SUMMARIZATION_PROMPT,
    turnPrefixSummarizationPrompt: TURN_PREFIX_SUMMARIZATION_PROMPT,
};

export type SummaryRequester = (
    aiContext: AiContext,
    options: SimpleStreamOptions,
) => Promise<AssistantMessage>;

/**
 * Compaction summarizer delegating chunking, split-turn parallelism, telemetry spans,
 * and adaptive-thinking capping to `pi-harness`'s `compactWithRequest`.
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
    if (
        preparation.messagesToSummarize.length === 0 &&
        (!preparation.isSplitTurn || preparation.turnPrefixMessages.length === 0)
    ) {
        return err(new CompactionError("summarization_failed", NO_MESSAGES_TO_SUMMARIZE));
    }

    const requester: SummaryRequester =
        requesterOverride ??
        ((aiContext, options) =>
            retryAssistantCall(
                () => models.completeSimple(model, aiContext, options),
                retry,
                options.signal,
            ));

    return compactWithRequest(
        preparation,
        {
            model,
            customInstructions,
            reasoningMode: "auto",
            prompts: TACO_COMPACTION_PROMPTS,
        },
        (aiContext, options) => requester(aiContext, options),
        context,
    );
}
