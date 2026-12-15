/**
 * Run one Codex subagent turn through the optional SDK. This runner owns the
 * native thread, transcript, abort distinction, and resumable-state callback;
 * conversation queueing and spawn/resume integration live above it.
 */

import { createHash } from "node:crypto";
import type { SessionId } from "@taco-ai/protocol";
import type {
    CodexAgentConfig,
    CodexApprovalPolicy,
    CodexSandboxMode,
    SubagentProgressSink,
} from "../../../agents/types.ts";
import { harnessContext } from "../../../lib/harnessContext.ts";
import { createLogger } from "../../../lib/logger.ts";
import { scrubbedProcessEnv } from "../../models/providerKeyStore.ts";
import type { AgentMessage, Session } from "../../pi/types.ts";
import { value } from "../../pi/values.ts";
import { createNativeSubagentRunContext } from "../nativeRunContext.ts";
import { subagentStartedResult, subagentTurnResult } from "../subagentProgress.ts";
import { type CodexSdkModule, type CodexThreadOptions, createCodexClient } from "./codexSdk.ts";
import { CodexTranscript } from "./codexTranscript.ts";

const log = createLogger("sidecar.codexRunner");

export interface RunCodexSubagentArgs {
    readonly subSessionId: SessionId;
    readonly agentType: string;
    readonly prompt: string;
    readonly resumeThreadId?: string;
    readonly onThreadId?: (id: string) => Promise<void>;
    readonly rolePrompt?: string;
    readonly config?: CodexAgentConfig;
    readonly mcpServers?: Record<string, Record<string, unknown>>;
    readonly cwd: string;
    readonly skipGitRepoCheck?: boolean;
    readonly abortController: AbortController;
    readonly onUpdate?: SubagentProgressSink;
    readonly appendMessages: (messages: AgentMessage[]) => Promise<void>;
    /** Test seam; production dynamically loads the pinned SDK. */
    readonly loadSdk?: () => Promise<CodexSdkModule>;
}

export interface CodexRunResult {
    subSessionId: SessionId;
    resultText: string;
    isError: boolean;
    aborted?: boolean;
    partial?: boolean;
}

function threadOptions(args: RunCodexSubagentArgs): CodexThreadOptions {
    return {
        workingDirectory: args.cwd,
        threadSource: "taco",
        // Absent = the user's own Codex configuration decides.
        ...(args.config?.model ? { model: args.config.model } : {}),
        ...(args.config?.sandbox !== undefined ? { sandboxMode: args.config.sandbox } : {}),
        ...(args.config?.approvalPolicy !== undefined
            ? { approvalPolicy: args.config.approvalPolicy }
            : {}),
        ...(args.skipGitRepoCheck ? { skipGitRepoCheck: true } : {}),
    };
}

/** Run one fresh/resumed Codex turn. Never throws. */
export async function runCodexSubagent(args: RunCodexSubagentArgs): Promise<CodexRunResult> {
    const { subSessionId, agentType } = args;
    const signal = args.abortController.signal;
    const context = createNativeSubagentRunContext({
        subSessionId,
        agentType,
        signal,
        onUpdate: args.onUpdate,
        appendMessages: args.appendMessages,
        log,
        publishWarnLabel: "codex progress callback failed",
        persistWarnLabel: "failed to persist codex transcript",
        captureWriteError: true,
    });
    const { publish, persist, flushWrites, fail, failAfter, abortText, markResumable, writeError } =
        context;

    if (args.resumeThreadId !== undefined) {
        const resumeThreadId = args.resumeThreadId.trim();
        if (resumeThreadId === "" || resumeThreadId !== args.resumeThreadId) {
            return fail(
                "Codex resume state is invalid: the saved native thread id is empty or malformed. " +
                    "Create a fresh agent explicitly instead of overwriting the conversation mapping.",
            );
        }
    }
    publish(
        subagentStartedResult({
            subSessionId,
            agentType,
            resumability: args.resumeThreadId ? "resumable" : "not_resumable",
        }),
        { checkpoint: true },
    );
    if (signal.aborted) {
        return fail(abortText(0), true);
    }
    let savedThreadId = args.resumeThreadId;

    persist([{ role: "user", content: args.prompt, timestamp: Date.now() }]);
    const transcript = new CodexTranscript();
    let turns = 0;
    let streamError: string | undefined;
    let completed = false;
    let thrown: unknown;

    try {
        await flushWrites();
        const promptWriteError = writeError();
        if (promptWriteError !== undefined) {
            throw new Error(`failed to persist the Codex prompt: ${promptWriteError}`);
        }
        const sdk = await (args.loadSdk?.() ??
            import("./codexSdk.ts").then((m) => m.loadCodexSdk()).then((m) => m.module));
        const config: Record<string, unknown> = {};
        if (args.rolePrompt) config.developer_instructions = args.rolePrompt;
        if (args.mcpServers) config.mcp_servers = args.mcpServers;
        const codex = createCodexClient(sdk, {
            env: scrubbedProcessEnv(),
            ...(Object.keys(config).length > 0 ? { config } : {}),
        });
        const options = threadOptions(args);
        const thread = savedThreadId
            ? codex.resumeThread(savedThreadId, options)
            : codex.startThread(options);
        const stream = await thread.runStreamed(args.prompt, { signal });
        for await (const event of stream.events) {
            if (event.type === "thread.started" && event.thread_id) {
                if (args.resumeThreadId && event.thread_id !== args.resumeThreadId) {
                    streamError =
                        `Codex resumed thread ${args.resumeThreadId} reported a different native thread ` +
                        `${event.thread_id}; refusing to overwrite the saved conversation mapping.`;
                    break;
                }
                if (!args.resumeThreadId && event.thread_id !== savedThreadId) {
                    if (args.onThreadId) {
                        await args.onThreadId(event.thread_id);
                        savedThreadId = event.thread_id;
                        markResumable();
                    }
                }
                continue;
            }
            if (event.type === "turn.completed") {
                completed = true;
                continue;
            }
            if (event.type === "turn.failed") {
                streamError = event.error?.message ?? "Codex turn failed";
                break;
            }
            if (event.type === "error") {
                streamError = event.message ?? "Codex stream failed";
                break;
            }
            const messages = transcript.push(event);
            if (messages.length > 0) {
                persist(messages);
                for (const message of messages) {
                    if (message.role !== "assistant") continue;
                    const hasText = message.content.some((entry) => entry.type === "text");
                    if (!hasText) continue;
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
            }
        }
        persist(transcript.flush());
    } catch (error) {
        thrown = error;
    }
    await flushWrites();

    if (signal.aborted) {
        return fail(abortText(turns), true);
    }

    const lastText = transcript.lastAssistantText;
    const resumability = savedThreadId ? "resumable" : "not_resumable";
    if (thrown !== undefined)
        return failAfter(thrown instanceof Error ? thrown.message : String(thrown), {
            turns,
            lastText,
            resumability,
        });
    const writeErrorMessage = writeError();
    if (writeErrorMessage !== undefined)
        return failAfter(`failed to persist Codex transcript: ${writeErrorMessage}`, {
            turns,
            lastText,
            resumability,
        });
    if (streamError !== undefined) return failAfter(streamError, { turns, lastText, resumability });
    if (!completed)
        return failAfter("Codex ended without completing a turn", {
            turns,
            lastText,
            resumability,
        });
    if (lastText.trim() === "") return fail("subagent returned an empty response");
    return { subSessionId, resultText: lastText, isError: false };
}

/** Durable mapping from a Taco child session to its native Codex thread. */
export interface CodexState {
    nativeThreadId: string;
    cwd: string;
    profileIdentity: string;
    sdkVersion: string;
    threadOptions: {
        /** Absent = the user's own Codex configuration picks the model. */
        model?: string;
        sandbox?: CodexSandboxMode;
        approvalPolicy?: CodexApprovalPolicy;
        skipGitRepoCheck?: boolean;
        communicationTools?: readonly string[];
    };
}

const CODEX_STATE = value<CodexState>("taco.codex.session");

export async function readCodexState(session: Session): Promise<CodexState | undefined> {
    const raw = (await session.getValue(CODEX_STATE, harnessContext))?.value;
    if (!raw || typeof raw !== "object") return undefined;
    const state = raw as Partial<CodexState>;
    if (
        typeof state.nativeThreadId !== "string" ||
        state.nativeThreadId.trim() === "" ||
        typeof state.cwd !== "string" ||
        typeof state.profileIdentity !== "string" ||
        typeof state.sdkVersion !== "string" ||
        !state.threadOptions ||
        typeof state.threadOptions !== "object"
    ) {
        return undefined;
    }
    return state as CodexState;
}

export async function writeCodexState(session: Session, state: CodexState): Promise<void> {
    await session.setValue(CODEX_STATE, state, harnessContext);
}

/** Stable identity for the profile options that a native resume must not mutate. */
export function codexProfileIdentity(
    agentType: string,
    config:
        | {
              model?: string;
              sandbox?: CodexSandboxMode;
              approvalPolicy?: CodexApprovalPolicy;
          }
        | undefined,
    communicationTools?: readonly string[],
    rolePrompt?: string,
): string {
    return JSON.stringify({
        agentType,
        model: config?.model ?? null,
        sandbox: config?.sandbox ?? null,
        approvalPolicy: config?.approvalPolicy ?? null,
        communicationTools: [...(communicationTools ?? [])].sort(),
        rolePromptHash: rolePrompt ? createHash("sha256").update(rolePrompt).digest("hex") : null,
    });
}
