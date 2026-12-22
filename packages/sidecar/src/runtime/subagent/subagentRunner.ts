/**
 * Run an attached subagent to completion and report its result.
 *
 * Split out of `AgentSpawner` because it is a self-contained sequence over one
 * already-attached session: the turn cap is local state, and the only thing it
 * needs from the spawner is a way to read the child's last assistant text.
 *
 * `readLastAssistantText` is used only on the settle paths (final answer, or the
 * partial answer left by a capped run). Per-turn progress reads the assistant
 * message off the `turn_end` event instead, so a running subagent adds no
 * session reads.
 */

import type {
    AgentToolDetails,
    CompactionFailureReason,
    SessionId,
    SubagentProgressDetails,
} from "@taco-ai/protocol";
import type { SubagentProgressSink } from "../../agents/types.ts";
import { createLogger } from "../../lib/logger.ts";
import type { SubagentBudgetState } from "../../tags/subagentBudget.ts";
import {
    COMPACTION_END_EVENT,
    COMPACTION_START_EVENT,
} from "../compaction/compactionController.ts";
import type { AttachedSession } from "../harness/attachedSession.ts";
import { isAbortedTurn } from "../harness/harnessErrors.ts";
import type { AgentToolResult, HarnessEvent } from "../pi/types.ts";
import {
    resolveWaitingInteraction,
    type WaitingInteraction,
} from "../session/waitingInteraction.ts";
import {
    assistantText,
    failedResult,
    isSubagentTimeoutReason,
    neutralizeControlTags,
    partialResult,
    SUBAGENT_STOPPED_TEXT,
    type SubagentResumability,
    subagentNoticeResult,
    subagentStartedResult,
    subagentTimeoutText,
    subagentTurnResult,
} from "./subagentProgress.ts";

type SubagentSessionEvent =
    | HarnessEvent
    | { type: typeof COMPACTION_START_EVENT; tokensBefore?: number }
    | {
          type: typeof COMPACTION_END_EVENT;
          reason?: CompactionFailureReason;
          committed?: { summaryChars: number; fromHook: boolean; tokensBefore?: number };
          silent?: boolean;
      };

export interface RunAttachedSubagentArgs {
    readonly subSessionId: SessionId;
    readonly attached: AttachedSession;
    readonly prompt: string;
    /** Metadata agentType / event agentType (must be consistent). Labels progress updates. */
    readonly agentType: string;
    /**
     * Whether chatToAgent can resume this child. Drives what the durable
     * checkpoint tells the model to do after an interruption; see
     * SubagentResumability. Defaults to `not_resumable` so a new caller has to
     * opt in rather than inherit guidance that may not hold for it.
     */
    readonly resumability?: SubagentResumability;
    /**
     * The **remaining** turn budget for this run — callers are responsible for
     * subtracting already-consumed turns. Enforced by counting `turn_end` and
     * aborting, because `AgentHarnessOptions` exposes no turn limit.
     */
    readonly maxTurns?: number;
    /**
     * The run's budget, shared with the reminder hook that warns the model as
     * the run nears a limit. The runner writes `turnsUsed` into it on every
     * completed turn; the hook reads it live.
     */
    readonly budget?: SubagentBudgetState;
    readonly signal?: AbortSignal;
    /**
     * Streaming-update sink. The started update is checkpointed so an
     * interrupted call leaves the child's session id in the transcript; turn
     * updates are live-only.
     */
    readonly onUpdate?: SubagentProgressSink;
    /** Read the child's current branch for its last assistant text. */
    readonly readLastAssistantText: (
        subSessionId: SessionId,
    ) => Promise<{ text: string; isEmpty: boolean }>;
}

/**
 * Run prompt on an already-attached child harness and extract the final text.
 * Shared by a fresh spawn (after attach) and a resume (after re-attaching to a
 * pre-existing session).
 *
 * Never throws — every failure is reported as `{ isError: true }`, and a run
 * that hit the turn cap degrades to a partial answer rather than an error.
 */
export interface SubagentRunResult {
    subSessionId: SessionId;
    resultText: string;
    isError: boolean;
    failurePhase?: Extract<AgentToolDetails, { status: "error" }>["failurePhase"];
    aborted?: boolean;
    partial?: boolean;
    waiting?: WaitingInteraction;
}

export async function runAttachedSubagent(
    args: RunAttachedSubagentArgs,
): Promise<SubagentRunResult> {
    const { subSessionId, attached, agentType, readLastAssistantText } = args;
    const onUpdate = args.onUpdate;
    // Single point where this runner asserts its payload shape onto the sink:
    // the sink is typed over `never` so every tool callback is assignable to it
    // (see SubagentProgressSink), which leaves the payload assertion here.
    const publish = (
        payload: AgentToolResult<SubagentProgressDetails>,
        options?: { checkpoint: true },
    ): void => {
        onUpdate?.(payload as AgentToolResult<never>, options);
    };

    // Publish the recovery handle before the child does any work: if the process
    // dies mid-run, pi folds this checkpoint's content into the interrupted tool
    // result, and that session id is what lets the model resume instead of
    // re-spawning. See subagentProgress.ts.
    publish(
        subagentStartedResult({
            subSessionId,
            agentType,
            resumability: args.resumability ?? "not_resumable",
        }),
        { checkpoint: true },
    );

    // The turn cap is enforced here rather than by the harness, which takes
    // no turn limit: count completed turns and abort on the cap. Whatever
    // the child produced up to that point is still returned below, so a
    // capped run degrades to a partial answer instead of an error.
    const cap = args.maxTurns !== undefined && args.maxTurns > 0 ? args.maxTurns : undefined;
    // The hook reads the budget's cap; derive it from the one this runner
    // enforces so the warning and the abort can never disagree (a resume is
    // handed the *remaining* budget, not the profile's original cap).
    if (args.budget && cap !== undefined) args.budget.maxTurns = cap;
    let turnsUsed = 0;
    let lastTurnText: string | undefined;
    let hitCap = false;
    let acceptingUpdates = true;
    const notify = (text: string): void => {
        if (!onUpdate || !acceptingUpdates) return;
        publish(subagentNoticeResult({ subSessionId, agentType, turns: turnsUsed, text }));
    };
    const onSessionEvent = (event: SubagentSessionEvent): void => {
        if (event.type === COMPACTION_START_EVENT) {
            notify("compacting context\u2026");
            return;
        }
        if (event.type === COMPACTION_END_EVENT) {
            if (event.committed) notify("context compacted");
            else if (!event.silent && event.reason)
                notify(`context compaction failed (${event.reason})`);
            return;
        }
        if (event.type !== "turn_end") return;
        turnsUsed++;
        // The budget object is the same one the reminder hook reads, so the
        // model sees the count as it grows.
        if (args.budget) args.budget.turnsUsed = turnsUsed;
        // The failing turn is usually an empty error message; keep the last
        // turn that actually said something.
        const turnText = assistantText(event.message);
        if (turnText.trim() !== "") lastTurnText = turnText;
        if (cap !== undefined && turnsUsed >= cap && !hitCap) {
            hitCap = true;
            void attached.abort();
        }
        if (!onUpdate || !acceptingUpdates) return;
        // Progress text comes off the event itself, not off disk: `turn_end`
        // already carries the assistant message that just completed, so this
        // stays synchronous — no per-turn branch read, and no ordering window
        // in which a slow read could publish after a newer turn or after the
        // run settled.
        publish(
            subagentTurnResult({
                subSessionId,
                agentType,
                turns: turnsUsed,
                lastText: turnText,
            }),
        );
    };
    attached.on("event", onSessionEvent);

    // Propagate cancellation into the child harness. `args.signal?.aborted`
    // below only covers a signal that fired before the prompt; without this
    // listener nothing tells the child to stop, and pi's abort awaits this
    // tool's execute() — so a parent abort (or a background run's own
    // timeout controller) could not actually stop a running subagent.
    const onAbortSignal = (): void => {
        void attached.abort();
    };
    args.signal?.addEventListener("abort", onAbortSignal, { once: true });

    let promptStarted = false;
    let baselineText = "";
    try {
        // Setup can outlive the parent turn. An abort event that already fired
        // will not reach the listener below; do not read or admit a new child run.
        args.signal?.throwIfAborted();
        if (args.signal) {
            try {
                baselineText = (await readLastAssistantText(subSessionId)).text;
            } catch {
                // A missing baseline only limits partial extraction; it must not block the run.
            }
        }
        promptStarted = true;
        const reply = await attached.prompt(args.prompt, undefined, undefined, args.signal);
        const waiting = resolveWaitingInteraction(reply, subSessionId);
        if (waiting) {
            return { subSessionId, resultText: "", isError: false, waiting };
        }
    } catch (e) {
        // hitCap before signal.aborted: keep partial answer instead of discarding it.
        if (hitCap) {
            const { text: rawText } = await readLastAssistantText(subSessionId);
            // The child's own text reaches the parent verbatim from here — scrub
            // any control-tag shape it might contain before it does (see
            // subagentProgress.ts's neutralizeControlTags for why).
            const { text } = neutralizeControlTags(rawText);
            return {
                subSessionId,
                resultText: partialResult(text, cap ?? turnsUsed),
                isError: false,
                partial: true,
            };
        }
        if (args.signal?.aborted || isAbortedTurn(e)) {
            const reason = args.signal?.reason;
            const notice = isSubagentTimeoutReason(reason)
                ? subagentTimeoutText({ timeoutMinutes: reason.timeoutMinutes, turnsUsed })
                : SUBAGENT_STOPPED_TEXT;
            let rawText = lastTurnText ?? "";
            if (!rawText && promptStarted) {
                try {
                    const stored = await readLastAssistantText(subSessionId);
                    if (stored.text.trim() !== "" && stored.text !== baselineText)
                        rawText = stored.text;
                } catch {
                    // The stop still succeeds if transcript extraction fails.
                }
            }
            const { text } = neutralizeControlTags(rawText.trim());
            return {
                subSessionId,
                resultText: text ? `${notice}\n\n[partial findings]\n${text}` : notice,
                isError: true,
                aborted: true,
                ...(text ? { partial: true } : {}),
            };
        }

        return {
            subSessionId,
            resultText: failedResult({
                error: e instanceof Error ? e.message : String(e),
                subSessionId,
                turns: turnsUsed,
                lastText: lastTurnText,
                resumability: args.resumability ?? "not_resumable",
            }),
            isError: true,
        };
    } finally {
        acceptingUpdates = false;
        attached.off("event", onSessionEvent);
        args.signal?.removeEventListener("abort", onAbortSignal);
    }

    // Extract last assistant text. An empty reply is a failure, not a
    // success whose text happens to be the literal string below.
    const { text: rawText, isEmpty } = await readLastAssistantText(subSessionId);
    if (isEmpty) {
        return {
            subSessionId,
            resultText: "subagent returned an empty response",
            isError: true,
        };
    }
    // Scrub before this reaches the parent — same reasoning as the
    // partial-cap branch above.
    const { text } = neutralizeControlTags(rawText);
    return { subSessionId, resultText: text, isError: false };
}

const startupLog = createLogger("sidecar.subagent");

/** Startup can fail with a persisted child but without ever submitting its prompt. */
export function subagentStartupFailure(
    args: { childSessionId: SessionId; parentSessionId: SessionId; parentToolCallId: string },
    failurePhase: NonNullable<SubagentRunResult["failurePhase"]>,
    error: unknown,
): SubagentRunResult {
    startupLog
        .child({
            subSessionId: args.childSessionId,
            parentSessionId: args.parentSessionId,
            parentToolCallId: args.parentToolCallId,
            failurePhase,
        })
        .error("subagent startup failed", error);
    const detail = error instanceof Error ? error.message : String(error);
    return {
        subSessionId: args.childSessionId,
        isError: true,
        failurePhase,
        resultText: `Subagent startup failed during ${failurePhase}, before this attempt submitted a prompt to the child: ${detail}`,
    };
}
