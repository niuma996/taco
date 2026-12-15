/**
 * Run scaffolding shared by the native subagent runners (ACP, Claude Code,
 * Codex).
 *
 * The three runners differ in how they reach their agent; publishing
 * progress, persisting the transcript and shaping a failure are the same
 * shape in all three, so they live here. Protocol parsing and the SDK bridge
 * stay in each runner.
 */

import type { SessionId, SubagentProgressDetails } from "@taco-ai/protocol";
import type { SubagentProgressSink } from "../../agents/types.ts";
import type { Logger } from "../../lib/logger.ts";
import type { AgentMessage, AgentToolResult } from "../pi/types.ts";
import {
    failedResult,
    isSubagentTimeoutReason,
    SUBAGENT_STOPPED_TEXT,
    type SubagentResumability,
    subagentStartedResult,
    subagentTimeoutText,
} from "./subagentProgress.ts";

/** A failed run's result. `aborted` is present only for a deliberate stop. */
interface NativeRunFailure {
    readonly subSessionId: SessionId;
    readonly resultText: string;
    readonly isError: true;
    readonly aborted?: true;
}

/** How far a failed run got — read at the call site, never captured earlier. */
interface NativeRunSnapshot {
    readonly turns: number;
    readonly lastText: string;
    readonly resumability: SubagentResumability;
}

export interface NativeSubagentRunContextOptions {
    readonly subSessionId: SessionId;
    readonly agentType: string;
    /** The run's signal; its abort reason decides the abort text. */
    readonly signal: AbortSignal;
    readonly onUpdate?: SubagentProgressSink;
    readonly appendMessages: (messages: AgentMessage[]) => Promise<void>;
    /** The engine's own logger, so a warning keeps its subsystem scope. */
    readonly log: Logger;
    /**
     * Warn label for a progress callback that throws. Without it the throw
     * propagates to the caller.
     */
    readonly publishWarnLabel?: string;
    /** Warn label for a transcript write that fails. */
    readonly persistWarnLabel: string;
    /** Record the first write error so the run can fail on it. */
    readonly captureWriteError?: boolean;
}

export interface NativeSubagentRunContext {
    publish(
        payload: AgentToolResult<SubagentProgressDetails>,
        options?: { checkpoint: true },
    ): void;
    persist(messages: AgentMessage[]): void;
    flushWrites(): Promise<void>;
    fail(resultText: string, aborted?: boolean): NativeRunFailure;
    failAfter(error: string, snapshot: NativeRunSnapshot): NativeRunFailure;
    abortText(turnsUsed: number): string;
    markResumable(): void;
    /** First write error, or undefined when the run does not capture them. */
    writeError(): string | undefined;
}

export function createNativeSubagentRunContext(
    options: NativeSubagentRunContextOptions,
): NativeSubagentRunContext {
    const { subSessionId, agentType, signal, log } = options;

    const publish = (
        payload: AgentToolResult<SubagentProgressDetails>,
        publishOptions?: { checkpoint: true },
    ): void => {
        if (options.publishWarnLabel === undefined) {
            options.onUpdate?.(payload as AgentToolResult<never>, publishOptions);
            return;
        }
        try {
            options.onUpdate?.(payload as AgentToolResult<never>, publishOptions);
        } catch (error) {
            log.warn(options.publishWarnLabel, {
                subSessionId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    };

    let writes: Promise<void> = Promise.resolve();
    let writeError: string | undefined;
    const persist = (messages: AgentMessage[]): void => {
        if (messages.length === 0) return;
        writes = writes
            .then(() => options.appendMessages(messages))
            .catch((error: unknown) => {
                const message = error instanceof Error ? error.message : String(error);
                if (options.captureWriteError === true) writeError ??= message;
                log.warn(options.persistWarnLabel, {
                    subSessionId,
                    error: message,
                });
            });
    };

    const flushWrites = async (): Promise<void> => {
        await writes;
    };

    const fail = (resultText: string, aborted = false): NativeRunFailure => ({
        subSessionId,
        resultText,
        isError: true,
        ...(aborted ? { aborted: true } : {}),
    });

    const failAfter = (error: string, snapshot: NativeRunSnapshot): NativeRunFailure =>
        fail(
            failedResult({
                error,
                subSessionId,
                turns: snapshot.turns,
                lastText: snapshot.lastText,
                resumability: snapshot.resumability,
            }),
        );

    const abortText = (turnsUsed: number): string => {
        const reason = signal.reason;
        return isSubagentTimeoutReason(reason)
            ? subagentTimeoutText({ timeoutMinutes: reason.timeoutMinutes, turnsUsed })
            : SUBAGENT_STOPPED_TEXT;
    };

    const markResumable = (): void => {
        publish(
            subagentStartedResult({
                subSessionId,
                agentType,
                resumability: "resumable",
            }),
            { checkpoint: true },
        );
    };

    return {
        publish,
        persist,
        flushWrites,
        fail,
        failAfter,
        abortText,
        markResumable,
        writeError: () => writeError,
    };
}
