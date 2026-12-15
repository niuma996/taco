/**
 * Run one ACP subagent turn against an external agent process. This runner
 * owns the process lifetime, the SDK connection, the transcript, the abort
 * distinction, and the resumable-state callback; conversation queueing and
 * spawn/resume integration live above it. Never throws.
 */

import {
    type AgentCapabilities,
    type LoadSessionResponse,
    type McpServer,
    methods,
    type NewSessionResponse,
    type ResumeSessionResponse,
    type SessionConfigSelectGroup,
    type SessionConfigSelectOption,
    type StopReason,
} from "@agentclientprotocol/sdk";
import type { SessionId } from "@taco-ai/protocol";
import type { AcpAgentConfig, SubagentProgressSink } from "../../../agents/types.ts";
import { createLogger } from "../../../lib/logger.ts";
import type { AgentMessage } from "../../pi/types.ts";
import { createNativeSubagentRunContext } from "../nativeRunContext.ts";
import {
    SUBAGENT_STOPPED_TEXT,
    subagentStartedResult,
    subagentTurnResult,
} from "../subagentProgress.ts";
import { type AcpClientHandle, connectAcpClient } from "./acpClient.ts";
import { killAcpProcessTree, type SpawnedAcpProcess, spawnAcpProcess } from "./acpProcess.ts";
import { AcpTranscript } from "./acpTranscript.ts";

const log = createLogger("sidecar.acpRunner");

/** Grace window for session/cancel before the process tree is killed. */
const ABORT_GRACE_MS = 2000;
const STARTUP_TIMEOUT_MS = 30_000;

export interface RunAcpSubagentArgs {
    readonly subSessionId: SessionId;
    readonly agentType: string;
    readonly prompt: string;
    readonly rolePrompt?: string;
    readonly config: AcpAgentConfig;
    readonly cwd: string;
    /** Fence for the agent's fs/* requests: workspace root plus granted associations. */
    readonly allowedRoots: readonly string[];
    /** Native ACP session id when resuming; absent on a fresh spawn. */
    readonly resumeSessionId?: string;
    /** Persist hook fired once a resumable agent hands out its session id. */
    readonly onSessionId?: (
        id: string,
        agentName?: string,
        protocolVersion?: number,
    ) => Promise<void>;
    readonly abortController: AbortController;
    readonly onUpdate?: SubagentProgressSink;
    readonly appendMessages: (messages: AgentMessage[]) => Promise<void>;
    /** Test seam; production spawns the definition's command. */
    readonly spawnProcess?: typeof spawnAcpProcess;
    /** Test seam; production connects over the spawned process stdio. */
    readonly startClient?: typeof connectAcpClient;
}

export interface AcpRunResult {
    subSessionId: SessionId;
    resultText: string;
    isError: boolean;
    aborted?: boolean;
    partial?: boolean;
}

/** Convert the definition's MCP server list to the wire shape (headers/env become arrays). */
function toWireMcpServers(config: AcpAgentConfig): McpServer[] {
    return (config.mcpServers ?? []).map((server): McpServer => {
        if ("url" in server) {
            return {
                type: server.type,
                name: server.name,
                url: server.url,
                headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({
                    name,
                    value,
                })),
            };
        }
        return {
            name: server.name,
            command: server.command,
            args: server.args ?? [],
            env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
        };
    });
}

function flattenOptions(
    options: Array<SessionConfigSelectOption | SessionConfigSelectGroup>,
): SessionConfigSelectOption[] {
    return options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Best-effort model selection; an agent without a model config option keeps its default. */
async function applyModelOption(
    handle: AcpClientHandle,
    sessionId: string,
    configOptions: NewSessionResponse["configOptions"],
    model: string | undefined,
    subSessionId: SessionId,
): Promise<void> {
    if (model === undefined) return;
    const select = (configOptions ?? []).find(
        (option) => option.type === "select" && option.category === "model",
    );
    if (select?.type !== "select") {
        log.warn("acp agent exposes no model config option; configured model ignored", {
            subSessionId,
            model,
        });
        return;
    }
    const match = flattenOptions(select.options).find(
        (option) => option.value === model || option.name.toLowerCase() === model.toLowerCase(),
    );
    if (match === undefined) {
        log.warn("acp agent does not offer the configured model; keeping its default", {
            subSessionId,
            model,
        });
        return;
    }
    await handle.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: select.id,
        value: match.value,
    });
}

function supportsSystemPrompt(capabilities: AgentCapabilities): boolean {
    return capabilities.sessionCapabilities?.systemPrompt != null;
}

/** Run one fresh/resumed ACP turn. Never throws. */
export async function runAcpSubagent(args: RunAcpSubagentArgs): Promise<AcpRunResult> {
    const { subSessionId, agentType } = args;
    const signal = args.abortController.signal;
    const context = createNativeSubagentRunContext({
        subSessionId,
        agentType,
        signal,
        onUpdate: args.onUpdate,
        appendMessages: args.appendMessages,
        log,
        publishWarnLabel: "acp progress callback failed",
        persistWarnLabel: "failed to persist acp transcript",
        captureWriteError: true,
    });
    const { publish, persist, flushWrites, fail, failAfter, abortText, markResumable, writeError } =
        context;

    if (args.resumeSessionId !== undefined) {
        const resumeSessionId = args.resumeSessionId.trim();
        if (resumeSessionId === "" || resumeSessionId !== args.resumeSessionId) {
            return fail(
                "ACP resume state is invalid: the saved native session id is empty or malformed. " +
                    "Create a fresh agent explicitly instead of overwriting the conversation mapping.",
            );
        }
    }
    let savedSessionId = args.resumeSessionId;
    publish(
        subagentStartedResult({
            subSessionId,
            agentType,
            resumability: savedSessionId ? "resumable" : "not_resumable",
        }),
        { checkpoint: true },
    );
    if (signal.aborted) {
        return fail(abortText(0), true);
    }

    persist([{ role: "user", content: args.prompt, timestamp: Date.now() }]);
    const transcript = new AcpTranscript();
    let turns = 0;
    let stopReason: StopReason | undefined;
    let thrown: unknown;

    // session/load replays the stored conversation as updates before it
    // resolves; those must not be persisted a second time.
    let droppingReplay = false;
    const onUpdate = (update: Parameters<AcpTranscript["push"]>[0]): void => {
        if (droppingReplay) return;
        const messages = transcript.push(update);
        if (messages.length === 0) return;
        persist(messages);
        for (const message of messages) {
            if (message.role !== "assistant") continue;
            if (!message.content.some((entry) => entry.type === "text")) continue;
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

    const spawnProcess = args.spawnProcess ?? spawnAcpProcess;
    const startClient = args.startClient ?? connectAcpClient;
    let spawned: SpawnedAcpProcess | undefined;
    let handle: AcpClientHandle | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelOnAbort: (() => void) | undefined;
    let activePromptSessionId: string | undefined;

    const killStartup = (reason?: Error) => {
        try {
            handle?.connection.close(reason);
        } catch {
            // Stream may already be closed.
        }
        if (spawned !== undefined) killAcpProcessTree(spawned.child);
    };

    try {
        await flushWrites();
        const promptWriteError = writeError();
        if (promptWriteError !== undefined) {
            throw new Error(`failed to persist the ACP prompt: ${promptWriteError}`);
        }
        spawned = spawnProcess({
            command: args.config.command,
            args: args.config.args ?? [],
            ...(args.config.env !== undefined ? { env: args.config.env } : {}),
            cwd: args.cwd,
        });
        cancelOnAbort = () => {
            if (activePromptSessionId !== undefined && handle !== undefined) {
                handle.connection.agent
                    .notify(methods.agent.session.cancel, { sessionId: activePromptSessionId })
                    .catch(() => {});
                graceTimer = setTimeout(() => {
                    if (spawned !== undefined) killAcpProcessTree(spawned.child);
                }, ABORT_GRACE_MS);
                graceTimer.unref?.();
                return;
            }
            killStartup(new Error("ACP subagent aborted during startup"));
        };
        if (signal.aborted) {
            cancelOnAbort();
            throw new Error("ACP subagent aborted during startup");
        }
        signal.addEventListener("abort", cancelOnAbort, { once: true });
        startupTimer = setTimeout(() => {
            killStartup(new Error(`ACP subagent startup timed out after ${STARTUP_TIMEOUT_MS}ms`));
        }, STARTUP_TIMEOUT_MS);
        startupTimer.unref?.();

        handle = await startClient(spawned, {
            allowedRoots: args.allowedRoots,
            cwd: args.cwd,
            permissions: args.config.permissions ?? "read-only",
            onUpdate,
        });
        const capabilities = handle.agentCapabilities;
        const mcpServers = toWireMcpServers(args.config);
        const systemPrompt =
            args.rolePrompt !== undefined && supportsSystemPrompt(capabilities)
                ? {
                      mode: "append" as const,
                      content: [{ type: "text" as const, text: args.rolePrompt }],
                  }
                : undefined;
        const additionalDirectories =
            capabilities.sessionCapabilities?.additionalDirectories != null
                ? args.allowedRoots.filter((root) => root !== args.cwd)
                : undefined;

        let nativeSessionId: string;
        let configOptions: NewSessionResponse["configOptions"];
        if (savedSessionId !== undefined) {
            nativeSessionId = savedSessionId;
            const resumeRequest = {
                sessionId: nativeSessionId,
                cwd: args.cwd,
                ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
                mcpServers,
                ...(systemPrompt !== undefined ? { systemPrompt } : {}),
            };
            let resumed: ResumeSessionResponse | LoadSessionResponse | undefined;
            if (capabilities.sessionCapabilities?.resume != null) {
                resumed = await handle.connection.agent.request(
                    methods.agent.session.resume,
                    resumeRequest,
                );
            } else if (capabilities.loadSession === true) {
                droppingReplay = true;
                try {
                    resumed = await handle.connection.agent.request(
                        methods.agent.session.load,
                        resumeRequest,
                    );
                } finally {
                    droppingReplay = false;
                }
            } else {
                throw new Error(
                    `the agent${handle.agentName ? ` (${handle.agentName})` : ""} cannot resume sessions: it advertises neither session/resume nor session/load`,
                );
            }
            configOptions =
                resumed !== undefined && resumed !== null && "configOptions" in resumed
                    ? resumed.configOptions
                    : undefined;
        } else {
            const created: NewSessionResponse = await handle.connection.agent.request(
                methods.agent.session.new,
                {
                    cwd: args.cwd,
                    mcpServers,
                    ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
                    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
                },
            );
            nativeSessionId = created.sessionId;
            configOptions = created.configOptions;
            const canResume =
                capabilities.sessionCapabilities?.resume != null ||
                capabilities.loadSession === true;
            if (args.onSessionId && canResume) {
                await args.onSessionId(nativeSessionId, handle.agentName, handle.protocolVersion);
                savedSessionId = nativeSessionId;
                markResumable();
            }
        }
        await applyModelOption(
            handle,
            nativeSessionId,
            configOptions,
            args.config.model,
            subSessionId,
        );

        // The systemPrompt capability degrades to a first-prompt prefix when
        // the agent cannot take one out-of-band. On resume the prefix already
        // lives in the conversation history, so it is not reapplied.
        const promptText =
            args.resumeSessionId === undefined &&
            args.rolePrompt !== undefined &&
            systemPrompt === undefined
                ? `${args.rolePrompt}\n\n${args.prompt}`
                : args.prompt;

        if (startupTimer !== undefined) {
            clearTimeout(startupTimer);
            startupTimer = undefined;
        }
        activePromptSessionId = nativeSessionId;
        let promptResponse: { stopReason: StopReason };
        try {
            promptResponse = await handle.connection.agent.request(methods.agent.session.prompt, {
                sessionId: nativeSessionId,
                prompt: [{ type: "text", text: promptText }],
            });
        } finally {
            activePromptSessionId = undefined;
            if (cancelOnAbort !== undefined) {
                signal.removeEventListener("abort", cancelOnAbort);
                if (graceTimer !== undefined) clearTimeout(graceTimer);
            }
        }
        stopReason = promptResponse.stopReason;
        persist(transcript.flush());
    } catch (error) {
        thrown = error;
    } finally {
        if (startupTimer !== undefined) clearTimeout(startupTimer);
        if (cancelOnAbort !== undefined) {
            signal.removeEventListener("abort", cancelOnAbort);
            if (graceTimer !== undefined) clearTimeout(graceTimer);
        }
        try {
            handle?.connection.close();
        } catch {
            // Closing a broken stream must not mask the run's own outcome.
        }
        if (spawned !== undefined) killAcpProcessTree(spawned.child);
    }
    await flushWrites();

    if (signal.aborted) {
        return fail(abortText(turns), true);
    }

    const lastText = transcript.lastAssistantText;
    const resumability = savedSessionId ? "resumable" : "not_resumable";
    if (thrown !== undefined) {
        const primary = spawned?.spawnError?.() ?? thrown;
        const message = primary instanceof Error ? primary.message : String(primary);
        const detail =
            spawned !== undefined && spawned.stderrTail() !== ""
                ? `${message}\nagent stderr: ${spawned.stderrTail()}`
                : message;
        return failAfter(detail, { turns, lastText, resumability });
    }
    const writeErrorMessage = writeError();
    if (writeErrorMessage !== undefined)
        return failAfter(`failed to persist ACP transcript: ${writeErrorMessage}`, {
            turns,
            lastText,
            resumability,
        });
    if (stopReason === undefined)
        return failAfter("ACP ended without completing a turn", { turns, lastText, resumability });
    if (stopReason === "cancelled") return fail(SUBAGENT_STOPPED_TEXT, true);
    if (stopReason === "refusal")
        return failAfter("the agent refused the request", { turns, lastText, resumability });
    if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
        return {
            subSessionId,
            resultText:
                lastText.trim() === ""
                    ? `[partial: agent stopped with ${stopReason}] subagent produced no answer before the limit.`
                    : `[partial: agent stopped with ${stopReason}]\n${lastText}`,
            isError: false,
            partial: true,
        };
    }
    if (lastText.trim() === "") return fail("subagent returned an empty response");
    return { subSessionId, resultText: lastText, isError: false };
}
