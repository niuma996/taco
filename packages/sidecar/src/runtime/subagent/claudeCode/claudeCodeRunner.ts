/**
 * Run one subagent turn on the user's local Claude Code CLI via the Agent SDK.
 *
 * Counterpart to `runAttachedSubagent` for `runtime: claude-code`: no pi
 * harness, so this drives the SDK stream and persists the transcript into the
 * child session. Never throws.
 *
 * taco only launches Claude Code; what the child may do is Claude Code's own
 * permission system's call. `permissionPrompts: "none"` denies every prompt
 * in-process — taco has no surface to answer one — and `disallowedTools` keeps
 * a definition's tool list from re-adding AskUserQuestion. `settingSources:
 * ["user"]` lets the CLI find the user's login; `strictMcpConfig` keeps their
 * MCP servers out. The env drops provider keys injected by taco; user-supplied
 * env keys remain. Files Claude Code writes bypass taco's file tools, so
 * checkpoints miss them.
 */

import { randomUUID } from "node:crypto";
import type { SessionId } from "@taco-ai/protocol";
import type { ClaudeCodePermissionMode, SubagentProgressSink } from "../../../agents/types.ts";
import { harnessContext } from "../../../lib/harnessContext.ts";
import { createLogger } from "../../../lib/logger.ts";
import { scrubbedProcessEnv } from "../../models/providerKeyStore.ts";
import type { AgentMessage, Session } from "../../pi/types.ts";
import { value } from "../../pi/values.ts";
import { createNativeSubagentRunContext } from "../nativeRunContext.ts";
import {
    partialResult,
    subagentNoticeResult,
    subagentStartedResult,
    subagentTurnResult,
} from "../subagentProgress.ts";
import {
    type ClaudeCodeCommunicationTools,
    claudeCodeCommunicationAllowedTools,
    createClaudeCodeCommunicationServer,
} from "./claudeCodeCommunication.ts";
import { ClaudeCodeInput, type ClaudeCodeInputHandle } from "./claudeCodeInput.ts";
import {
    type ClaudeAgentSdk,
    type ClaudeExecutableLookup,
    findClaudeExecutable,
    loadClaudeAgentSdk,
    type SdkMessage,
} from "./claudeCodeSdk.ts";
import { ClaudeCodeTranscript } from "./claudeCodeTranscript.ts";
import { turnBudgetHint } from "./turnBudgetHint.ts";

export type { ClaudeCodeInputHandle } from "./claudeCodeInput.ts";

const log = createLogger("sidecar.claudeCodeRunner");

/** Claude Code's own default toolset; used when a definition lists no tools. */
export const CLAUDE_CODE_TOOL_PRESET = { type: "preset", preset: "claude_code" } as const;

/**
 * Tools never handed to a Claude Code child, regardless of the definition's
 * list. AskUserQuestion would open an interactive prompt no one can answer:
 * `permissionPrompts: "none"` already drops it from the preset, and this
 * stops a definition's explicit tool list from adding it back. Verified
 * against SDK 0.3.299 + CLI 2.1.295: a disallowed tool never appears in the
 * init frame's tool list.
 */
const CLAUDE_CODE_BLOCKED_TOOLS = ["AskUserQuestion"] as const;

/** Permission mode when a definition names none. */
const DEFAULT_CLAUDE_CODE_PERMISSION_MODE: ClaudeCodePermissionMode = "auto";

/** Turn cap when the agent definition sets none. */
export const DEFAULT_CLAUDE_CODE_MAX_TURNS = 100;

const UNKNOWN_MODEL_WINDOW_ENV = "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT";

/**
 * Child env: taco-injected provider keys stay scrubbed, user env is kept.
 * Unknown provider model ids get a guessed context window in Claude Code and
 * can trigger auto-compact at the wrong threshold; default the guard off
 * unless the user explicitly set it.
 */
function claudeCodeChildEnv(): Record<string, string> {
    const env = scrubbedProcessEnv();
    if (env[UNKNOWN_MODEL_WINDOW_ENV] === undefined) env[UNKNOWN_MODEL_WINDOW_ENV] = "1";
    return env;
}

/** The SDK's wrapper around a nonzero CLI exit; its message only carries stderr. */
function isProcessExitFailure(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /^Claude Code process (?:exited with code|terminated by signal|aborted by user)\b/.test(
        message,
    );
}

export interface RunClaudeCodeSubagentArgs {
    readonly subSessionId: SessionId;
    readonly agentType: string;
    readonly prompt: string;
    readonly resumeSessionId?: string;
    readonly onSessionId?: (id: string) => Promise<void>;
    readonly onInputReady?: (handle: ClaudeCodeInputHandle) => void;
    readonly communicationTools?: ClaudeCodeCommunicationTools;
    /** md body of the agent definition, appended to Claude Code's own system prompt. */
    readonly rolePrompt?: string;
    readonly maxTurns?: number;
    /** Claude Code tool names; undefined = Claude Code's full preset. */
    readonly tools?: readonly string[];
    readonly permissionMode?: ClaudeCodePermissionMode;
    readonly cwd: string;
    readonly abortController: AbortController;
    readonly onUpdate?: SubagentProgressSink;
    /** Append messages to the child session's main branch, in order. */
    readonly appendMessages: (messages: AgentMessage[]) => Promise<void>;
    /** Test seam; production loads the optional SDK package. */
    readonly loadSdk?: () => Promise<ClaudeAgentSdk>;
    /** Test seam; production searches PATH. */
    readonly findExecutable?: () => ClaudeExecutableLookup;
}

export async function runClaudeCodeSubagent(
    args: RunClaudeCodeSubagentArgs,
): Promise<{ subSessionId: SessionId; resultText: string; isError: boolean; aborted?: boolean }> {
    const { subSessionId, agentType } = args;
    const signal = args.abortController.signal;
    const context = createNativeSubagentRunContext({
        subSessionId,
        agentType,
        signal,
        onUpdate: args.onUpdate,
        appendMessages: args.appendMessages,
        log,
        persistWarnLabel: "failed to persist claude-code transcript",
    });
    const { publish, fail, failAfter, abortText, markResumable } = context;

    publish(subagentStartedResult({ subSessionId, agentType, resumability: "not_resumable" }), {
        checkpoint: true,
    });

    let sdk: ClaudeAgentSdk;
    try {
        sdk = await (args.loadSdk ?? loadClaudeAgentSdk)();
    } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
    }
    const executable = (args.findExecutable ?? findClaudeExecutable)();
    if ("problem" in executable) return fail(executable.problem);

    if (signal.aborted) {
        return fail(abortText(0), true);
    }

    const maxTurns =
        args.maxTurns !== undefined && args.maxTurns > 0
            ? args.maxTurns
            : DEFAULT_CLAUDE_CODE_MAX_TURNS;
    const permissionMode = args.permissionMode ?? DEFAULT_CLAUDE_CODE_PERMISSION_MODE;
    const transcript = new ClaudeCodeTranscript();
    let turns = 0;
    let result: { subtype: string; isError: boolean; text: string; lastText: string } | undefined;
    let savedSessionId: string | undefined;
    let hasReply = false;
    let compacting = false;
    let compactFailure: string | undefined;
    // Appends are chained so the transcript lands in order even though the
    // SDK stream does not wait for them.
    const persist = (messages: AgentMessage[]): void => {
        context.persist(messages);
        for (const m of messages) {
            if (m.role !== "assistant") continue;
            turns++;
            publish(
                subagentTurnResult({
                    subSessionId,
                    agentType,
                    turns,
                    lastText: transcript.lastAssistantText,
                }),
            );
        }
    };

    const onSystemFrame = (frame: Extract<SdkMessage, { type: "system" }>): void => {
        if (frame.subtype === "status") {
            if (frame.status === "compacting" && !compacting) {
                compacting = true;
                log.info("claude context compaction started", { subSessionId, turns });
                publish(
                    subagentNoticeResult({
                        subSessionId,
                        agentType,
                        turns,
                        text: "compacting context\u2026",
                    }),
                );
            } else if (frame.status !== "compacting") {
                compacting = false;
            }
            if (frame.compact_result === "failed") {
                compacting = false;
                compactFailure = frame.compact_error?.trim() || "context compaction failed";
                log.warn("claude context compaction failed", {
                    subSessionId,
                    turns,
                    error: compactFailure,
                });
                publish(
                    subagentNoticeResult({
                        subSessionId,
                        agentType,
                        turns,
                        text: `context compaction failed: ${compactFailure}`,
                    }),
                );
            } else if (frame.compact_result === "success") {
                compacting = false;
                compactFailure = undefined;
            }
            return;
        }
        if (frame.subtype !== "compact_boundary") return;
        compacting = false;
        compactFailure = undefined;
        const meta = frame.compact_metadata;
        const tokens =
            meta?.pre_tokens !== undefined
                ? meta.post_tokens !== undefined
                    ? `${meta.pre_tokens} \u2192 ${meta.post_tokens} tokens`
                    : `${meta.pre_tokens} tokens`
                : undefined;
        log.info("claude context compacted", {
            subSessionId,
            turns,
            trigger: meta?.trigger,
            preTokens: meta?.pre_tokens,
            postTokens: meta?.post_tokens,
            durationMs: meta?.duration_ms,
        });
        publish(
            subagentNoticeResult({
                subSessionId,
                agentType,
                turns,
                text: tokens ? `context compacted (${tokens})` : "context compacted",
            }),
        );
    };

    const input = new ClaudeCodeInput((prompt) => {
        // An input can arrive between chunks of one assistant reply; keep that reply intact.
        persist([{ role: "user", content: prompt, timestamp: Date.now() }]);
    });
    input.send(args.prompt, randomUUID());
    const closeInput = () => input.close();
    signal.addEventListener("abort", closeInput, { once: true });
    let stream: ReturnType<ClaudeAgentSdk["query"]> | undefined;
    let communication: ReturnType<typeof createClaudeCodeCommunicationServer> | undefined;
    let thrown: unknown;
    try {
        if (args.communicationTools) {
            communication = createClaudeCodeCommunicationServer(args.communicationTools);
        }
        stream = sdk.query({
            prompt: input,
            options: {
                pathToClaudeCodeExecutable: executable.path,
                cwd: args.cwd,
                settingSources: ["user"],
                ...(permissionMode === "inherit" ? {} : { permissionMode }),
                ...(permissionMode === "bypassPermissions"
                    ? { allowDangerouslySkipPermissions: true }
                    : {}),
                permissionPrompts: "none",
                persistSession: true,
                ...(args.resumeSessionId !== undefined ? { resume: args.resumeSessionId } : {}),
                strictMcpConfig: true,
                mcpServers: communication ? { taco: communication } : {},
                ...(args.communicationTools
                    ? { allowedTools: claudeCodeCommunicationAllowedTools(args.communicationTools) }
                    : {}),
                tools: args.tools !== undefined ? [...args.tools] : CLAUDE_CODE_TOOL_PRESET,
                disallowedTools: [...CLAUDE_CODE_BLOCKED_TOOLS],
                maxTurns,
                abortController: args.abortController,
                env: claudeCodeChildEnv(),
                systemPrompt: {
                    type: "preset",
                    preset: "claude_code",
                    // Local only: never write the hint back into rolePrompt.
                    append: [args.rolePrompt, turnBudgetHint(maxTurns)]
                        .filter((s): s is string => !!s)
                        .join("\n\n"),
                },
                stderr: (data) => log.debug("claude stderr", { subSessionId, data }),
            },
        });
        args.onInputReady?.(input);
        for await (const frame of stream) {
            if (frame.type === "system") {
                if (
                    frame.subtype === "init" &&
                    frame.session_id &&
                    args.onSessionId &&
                    frame.session_id !== savedSessionId
                ) {
                    await args.onSessionId(frame.session_id);
                    savedSessionId = frame.session_id;
                    markResumable();
                }
                onSystemFrame(frame);
            }
            if (
                frame.type === "assistant" &&
                frame.message.content.some((block) => block.type === "text" && block.text?.trim())
            )
                hasReply = true;
            persist(transcript.push(frame));
            if (frame.type === "result") {
                persist(transcript.flush());
                result = {
                    subtype: frame.subtype,
                    isError: frame.is_error,
                    text: frame.result ?? frame.errors?.join("\n") ?? "",
                    lastText: hasReply ? transcript.lastAssistantText : "",
                };
                hasReply = false;
                input.complete(frame);
            }
        }
        input.finish();
    } catch (e) {
        thrown = e;
    } finally {
        input.close();
        signal.removeEventListener("abort", closeInput);
        try {
            stream?.close?.();
        } catch (e) {
            thrown ??= e;
        }
        try {
            await communication?.instance.close();
        } catch (e) {
            thrown ??= e;
        }
    }
    persist(transcript.flush());
    await context.flushWrites();

    if (signal.aborted) {
        return fail(abortText(turns), true);
    }
    const lastText = transcript.lastAssistantText;
    const resumability = savedSessionId ? "resumable" : "not_resumable";
    // Reaching maxTurns makes the CLI exit nonzero after yielding its result
    // frame, so the SDK throws a process-exit error. Check the capped result
    // first: its `result` field holds the last assistant text, not an error,
    // and the thrown path would otherwise report the answer as the failure.
    // A different thrown error (e.g. a streaming failure) still wins.
    if (
        result?.subtype === "error_max_turns" &&
        (thrown === undefined || isProcessExitFailure(thrown))
    ) {
        return {
            subSessionId,
            resultText: partialResult(result.lastText, maxTurns),
            isError: false,
        };
    }
    // A run can fail after real work (an API error mid-task), so the failure
    // carries how far it got and offers recovery only after the host saved the ID.
    if (thrown !== undefined) {
        const thrownMessage = thrown instanceof Error ? thrown.message : String(thrown);
        // The SDK throws the nonzero-exit error after yielding the CLI's error
        // result; its message only carries stderr (often a non-fatal warning),
        // while the result text holds the real API error.
        const resultError = result?.isError && result.text.trim() !== "" ? result.text : undefined;
        const reported =
            isProcessExitFailure(thrown) && resultError !== undefined
                ? resultError
                : isProcessExitFailure(thrown) && compactFailure !== undefined
                  ? compactFailure
                  : thrownMessage;
        return failAfter(reported, {
            turns,
            lastText,
            resumability,
        });
    }
    if (result === undefined)
        return failAfter(compactFailure ?? "Claude Code ended without a result", {
            turns,
            lastText,
            resumability,
        });
    // The CLI reports some failures (e.g. "Not logged in") as a successful
    // result whose text is the error, with no assistant reply to read.
    if (result.isError || result.subtype !== "success") {
        return failAfter(result.text || compactFailure || `Claude Code failed: ${result.subtype}`, {
            turns,
            lastText,
            resumability,
        });
    }
    if (result.lastText.trim() === "") return fail("subagent returned an empty response");
    return { subSessionId, resultText: result.lastText, isError: false };
}

export interface ClaudeCodeState {
    nativeSessionId: string;
    cwd: string;
    configDir?: string;
    tools?: readonly string[];
    permissionMode?: ClaudeCodePermissionMode;
}

const CLAUDE_CODE_STATE = value<ClaudeCodeState>("taco.claudeCode.session");

export async function readClaudeCodeState(session: Session): Promise<ClaudeCodeState | undefined> {
    return (await session.getValue(CLAUDE_CODE_STATE, harnessContext))?.value;
}

export async function writeClaudeCodeState(
    session: Session,
    state: ClaudeCodeState,
): Promise<void> {
    await session.setValue(CLAUDE_CODE_STATE, state, harnessContext);
}
