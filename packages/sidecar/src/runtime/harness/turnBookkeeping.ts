/**
 * turnBookkeeping — AttachedSession harness-event subscriber set: republishes desktop-consumed events onto session 'event' stream and runs turn-boundary bookkeeping (close checkpoint window, coordinate incremental memory extraction, fire once-per-attach title summary). Split out of create(); reads bus, session, getters only.
 */

import type { SessionEventPayload } from "@taco-ai/protocol";
import type { CheckpointManager } from "../../checkpoints/manager.ts";
import { createLogger } from "../../lib/logger.ts";
import type { TopicUsageTracker } from "../../memory/dream/usageTracker.ts";
import { type MemoryExtractor, sliceForExtraction } from "../../memory/index.ts";
import type { TacoToolContext } from "../../tools/context.ts";
import type { AgentHarness, AgentMessage, HarnessEvent, Session } from "../pi/types.ts";
import {
    buildBranchContext,
    buildMemoryExtractionMessages,
    findBranchEntries,
} from "../session/sessionBranch.ts";
import type { TitleSummarizer } from "../session/titleSummarizer.ts";

const log = createLogger("turnBookkeeping");

/**
 * REPUBLISHED_EVENTS — explicit harness event types forwarded onto AttachedSession's "event" stream: streaming, tool lifecycle, run/turn boundaries, queue, retry, usage.
 * Omits internal handler_error/fault, redundant entry_added, UI-irrelevant lane_created/value_update/config_update, and compaction_* (CompactionController republishes with paired lifecycle so push interlock holds).
 * `queue_item_settled` is republished for sidecar consumers (`queuedWatch`) and filtered out before the desktop wire push in `workspacePush.ts`.
 */
const REPUBLISHED_EVENTS = [
    "run_start",
    "run_end",
    "run_suspend",
    "run_resume",
    "turn_start",
    "turn_end",
    "message_start",
    "message_update",
    "message_end",
    "tool_start",
    "tool_update",
    "tool_end",
    "queue_update",
    "queue_item_settled",
    "retry_scheduled",
    "retry_start",
    "retry_end",
    "operation_abort",
    "navigation_start",
    "navigation_end",
    "usage",
] as const satisfies readonly HarnessEvent["type"][];

type WireEventType = SessionEventPayload["type"];
type RepublishedEventType = (typeof REPUBLISHED_EVENTS)[number];
/** Split into `session.tool_call_*` before they reach `session.event`. */
type SplitBeforeWire = "tool_start" | "tool_update" | "tool_end";
/** Consumed internally by sidecar (e.g. queuedWatch); filtered out before desktop wire push. */
type SidecarInternalOnly = "queue_item_settled";
/** Emitted by submitSessionAnswers rather than the harness event bus. */
type LocallyEmittedWireEvent = "ask_user_answer";
type MissingFromRepublish = Exclude<WireEventType, RepublishedEventType | LocallyEmittedWireEvent>;
type UnexpectedOnWire = Exclude<
    Exclude<RepublishedEventType, SplitBeforeWire | SidecarInternalOnly>,
    WireEventType
>;
/** Fails the build when the republish list and the wire union drift apart. */
const _republishMatchesWire: [MissingFromRepublish, UnexpectedOnWire] extends [never, never]
    ? true
    : never = true;

/** The harness events that reach a client — the republish set, narrowed by the list above. */
type RepublishedHarnessEvent = Extract<HarnessEvent, { type: (typeof REPUBLISHED_EVENTS)[number] }>;

export interface TurnBookkeepingArgs {
    readonly harness: AgentHarness<TacoToolContext>;
    readonly session: Session;
    /** Forward a harness event onto the session's "event" stream. */
    readonly emitEvent: (event: RepublishedHarnessEvent) => void;
    readonly getCheckpoints: () => CheckpointManager | undefined;
    readonly getExtractor: () => MemoryExtractor | undefined;
    readonly getTitleSummarizer: () => TitleSummarizer | undefined;
    readonly onRunEnd?: (status: "completed" | "aborted" | "failed") => void;
    /** Records successful `read`s of topic files; absent when memory is off. */
    readonly usageTracker?: TopicUsageTracker;
}

interface MemoryExtractionHandlerArgs {
    readonly stableEntries?: boolean;
    readonly buildContext: () => Promise<AgentMessage[]>;
    readonly getExtractor: () => MemoryExtractor | undefined;
}

/** Coordinate memory-tool offsets with one extraction per completed run. */
export function createMemoryExtractionHandlers(args: MemoryExtractionHandlerArgs): {
    onToolEnd(toolName: string, isError: boolean): void;
    onCompaction(): void;
    onRunEnd(status: "completed" | "aborted" | "failed"): void;
} {
    const { buildContext, getExtractor } = args;
    let pendingRememberCounts: Promise<number>[] = [];

    // Stable persisted entries survive compaction. Context-based callers must
    // discard offsets when summaries replace earlier messages.
    const onCompaction = (): void => {
        if (!args.stableEntries) pendingRememberCounts = [];
    };

    const onToolEnd = (toolName: string, isError: boolean): void => {
        if (toolName !== "memory" || isError) return;
        // Capture synchronously so run_end sees the offset regardless of microtask
        // timing. A failed snapshot resolves to Infinity and extracts nothing.
        pendingRememberCounts.push(
            buildContext()
                .then((messages) => messages.length)
                .catch((error) => {
                    log.warn(
                        "context build failed during memory offset snapshot, skipping:",
                        error instanceof Error ? error.message : String(error),
                    );
                    return Number.POSITIVE_INFINITY;
                }),
        );
    };

    const onRunEnd = (status: "completed" | "aborted" | "failed"): void => {
        // Offsets never leak into the next run, including failed and disabled ones.
        const promises = pendingRememberCounts;
        pendingRememberCounts = [];
        if (status !== "completed") return;
        const extractor = getExtractor();
        if (extractor === undefined) return;

        buildContext()
            .then(async (contextMessages) => {
                let sinceCount: number | undefined;
                if (promises.length > 0) {
                    const counts = await Promise.all(promises);
                    sinceCount = Math.min(...counts);
                }
                const lastHandled =
                    sinceCount === undefined
                        ? undefined
                        : contextMessages[Math.min(sinceCount, contextMessages.length) - 1];
                const skipThroughEntryId = (
                    lastHandled as (AgentMessage & { memoryEntryId?: string }) | undefined
                )?.memoryEntryId;
                if (skipThroughEntryId && Number.isFinite(sinceCount)) {
                    await extractor.onRunEnd(contextMessages, { skipThroughEntryId });
                } else {
                    const messages = sliceForExtraction(contextMessages, sinceCount);
                    if (messages.length > 0) await extractor.onRunEnd(messages);
                }
            })
            .catch((error) => {
                // Extraction is fire-and-forget and must not fail the run.
                log.warn(
                    "memory extraction after run_end failed:",
                    error instanceof Error ? error.message : String(error),
                );
            });
    };

    return { onToolEnd, onCompaction, onRunEnd };
}

/** Subscribe the republish + turn-boundary handlers; returns their disposers. */
export function wireTurnBookkeeping(args: TurnBookkeepingArgs): Array<() => void> {
    const { harness, session, emitEvent, getCheckpoints, getExtractor, getTitleSummarizer } = args;

    const republish = (event: RepublishedHarnessEvent): void => {
        if (
            event.type === "message_end" &&
            event.message.role === "assistant" &&
            event.message.stopReason === "error"
        ) {
            const { provider, model, errorMessage } = event.message;
            log.child({ sid: session.metadata.id, provider, model }).warn(
                /\bUND_ERR_SOCKET\b/i.test(errorMessage ?? "")
                    ? "Model request failed (UND_ERR_SOCKET)"
                    : "Model request failed",
            );
        }
        try {
            emitEvent(event);
        } catch (error) {
            // A downstream listener that throws must not abort this callback:
            // the checkpoint window close, memory extraction, and compaction
            // bookkeeping below still have to run. One bad subscriber never
            // starves the turn-boundary work.
            log.warn("event listener threw; continuing turn-boundary bookkeeping", {
                eventType: event.type,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    };

    const disposers: Array<() => void> = [];
    for (const type of REPUBLISHED_EVENTS) {
        disposers.push(harness.events.on(type, republish));
    }

    disposers.push(
        harness.events.on("turn_start", (event) => {
            getCheckpoints()?.beginTurn(event.turnId);
        }),
        harness.events.on("turn_end", async (event) => {
            // Memory extraction runs at run_end; checkpoint windows still close
            // after every model turn so the next write opens a fresh restore point.
            const entries = await findBranchEntries(session).catch(() => []);
            const anchorEntryId = [...entries]
                .reverse()
                .find(
                    (entry) => entry.type === "message" && entry.message.role === "assistant",
                )?.id;
            await getCheckpoints()?.endTurn(event.turnId, anchorEntryId);
        }),
    );

    const memoryHandlers = createMemoryExtractionHandlers({
        buildContext: () => buildMemoryExtractionMessages(session),
        getExtractor,
        stableEntries: true,
    });
    // `read` args arrive on tool_start; only a successful tool_end counts as use.
    const pendingReads = new Map<string, unknown>();
    const { usageTracker } = args;
    disposers.push(
        harness.events.on("tool_start", (event) => {
            if (usageTracker && event.toolName === "read") {
                pendingReads.set(event.toolCallId, (event.args as { path?: unknown } | null)?.path);
            }
        }),
        harness.events.on("tool_end", (event) => {
            memoryHandlers.onToolEnd(event.toolName, event.isError);
            if (pendingReads.has(event.toolCallId)) {
                const path = pendingReads.get(event.toolCallId);
                pendingReads.delete(event.toolCallId);
                if (!event.isError) usageTracker?.noteRead(path);
            }
        }),
        harness.events.on("compaction_end", () => {
            memoryHandlers.onCompaction();
        }),
        harness.events.on("run_end", (event) => {
            memoryHandlers.onRunEnd(event.status);
            args.onRunEnd?.(event.status);
        }),
    );

    // Title summarization — re-runs on every completed run_end so title tracks current topic; user rename wins permanently (titleSource 'user' never overwritten).
    // Guarded by single-flight concurrency (in-flight LLM summary + next run_end would race name writes): skip overlapping attempt since next run_end summarizes context including skipped turn.
    let summarizing = false;
    disposers.push(
        harness.events.on("run_end", (event) => {
            if (summarizing || event.status !== "completed") return;
            const summarizer = getTitleSummarizer();
            if (summarizer === undefined) return;
            summarizing = true;
            buildBranchContext(session)
                .then((messages) => summarizer.onRunEnd(messages))
                .catch((error) => {
                    // The context build itself failing must never surface as an
                    // unhandled rejection on this fire-and-forget chain.
                    // TitleSummarizer.onRunEnd already catches its own errors.
                    log.warn(
                        "title summarization after run_end failed:",
                        error instanceof Error ? error.message : String(error),
                    );
                })
                .finally(() => {
                    summarizing = false;
                });
        }),
    );

    // Flush batched usage on detach so a closed session's reads are not lost.
    if (usageTracker) disposers.push(() => usageTracker.flush());

    return disposers;
}
