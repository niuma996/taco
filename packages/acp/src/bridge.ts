/**
 * TacoAcpBridge — the ACP Agent implementation backed by the Taco daemon.
 *
 * One ACP connection maps onto the already-running single-instance daemon:
 * `session/new` and `session/load` create/attach a Taco session (with the
 * client's `mcpServers` mounted as the session's ephemeral MCP servers), and
 * the daemon's session pushes are translated into ACP `session/update`
 * notifications. Permission prompts are the one reverse direction: a Taco
 * `command_permission.requested` push becomes an ACP `session/request_permission`.
 */

import { createRequire } from "node:module";
import { isAbsolute, resolve } from "node:path";
import {
    type AgentContext,
    type AvailableCommand,
    type CancelNotification,
    type CloseSessionRequest,
    type ContentBlock,
    type InitializeRequest,
    type InitializeResponse,
    type LoadSessionRequest,
    type LoadSessionResponse,
    methods,
    type NewSessionRequest,
    type NewSessionResponse,
    PROTOCOL_VERSION,
    type PromptRequest,
    type PromptResponse,
    RequestError,
    type RequestPermissionRequest,
    type RequestPermissionResponse,
    type SessionConfigOption,
    type SessionId,
    type SessionUpdate,
    type SetSessionConfigOptionRequest,
    type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import {
    type AbortParams,
    type AbortResult,
    asSessionId,
    asWorkspaceId,
    type CheckpointsListResult,
    type CommandPermissionRequestedParams,
    type CommandPermissionResolvedParams,
    type CreateSessionParams,
    type CreateSessionResult,
    type EphemeralMcpState,
    ErrorCodes,
    type EventParams,
    type McpServerConfig,
    type PromptParams,
    type PromptResult,
    PushMethods,
    RPC,
    type ServerPush,
    type SessionAttachResult,
    type SessionCompactResult,
    type SessionContextInfoResult,
    type SessionHistory,
    type SessionHistoryParams,
    type SessionListModelsResult,
    type SkillsListResult,
    type SessionId as TacoSessionId,
    type TasksUpdatedParams,
    THINKING_LEVELS,
    type ToolCallEndParams,
    type ToolCallStartParams,
    type ToolCallUpdateParams,
} from "@taco-ai/protocol";
import { RpcRemoteError } from "@taco-ai/shared";
import {
    historyToUpdates,
    planFromTasks,
    promptToTaco,
    stopReason,
    toolCallFromEnd,
    toolCallFromStart,
    toTacoMcpServers,
} from "./translation.js";

export type BridgeLog = (line: string) => void;

/** The daemon slice the bridge needs; DaemonClient satisfies it, tests fake it. */
export interface DaemonConnection {
    call<TParams = unknown, TResult = unknown>(method: string, params: TParams): Promise<TResult>;
    onPush(handler: (push: ServerPush) => void): () => void;
    close(): Promise<void>;
}

interface SessionBinding {
    cwd: string;
    sessionId: TacoSessionId;
    /** The session's MCP servers, re-sent on prompt so a detach cannot silently drop them. */
    mcpServers?: readonly McpServerConfig[];
}

/** Permission options the bridge can honour: Taco scopes are once/session/global. */
const PERMISSION_OPTIONS = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
    {
        optionId: "allow_always",
        name: "Always allow for this session",
        kind: "allow_always" as const,
    },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" as const },
];

export class TacoAcpBridge {
    private readonly sessions = new Map<string, SessionBinding>();
    /**
     * Sessions this bridge attached, mapped to the workspace that owns them.
     * Each entry is one attach reference the daemon releases only for this
     * connection, so closing the editor never unmounts a session another
     * client still holds.
     */
    private readonly attachRefs = new Map<string, string>();
    /** Tool-call args per session, so `tool_call_end` can rebuild the edit diff it no longer carries. */
    private readonly toolArgs = new Map<string, Map<string, unknown>>();
    /** requestId → root ACP session + abort controller for cancelling stale editor prompts. */
    private readonly pendingPermissions = new Map<
        string,
        { sessionId: string; abort: AbortController }
    >();
    /** Per-session push serialization: an editor must see start before end. */
    private readonly pushQueues = new Map<string, Promise<void>>();
    private client?: AgentContext;
    private unsubscribe?: () => void;

    constructor(
        private readonly daemon: DaemonConnection,
        private readonly log: BridgeLog,
    ) {}

    setClient(client: AgentContext): void {
        this.client = client;
    }

    start(): void {
        this.unsubscribe = this.daemon.onPush((push) => this.dispatchPush(push));
    }

    async stop(): Promise<void> {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        // Detach before closing the socket: the daemon owns the MCP child
        // processes, and an editor that went away must not leave them running.
        for (const sessionId of [...this.attachRefs.keys()]) await this.release(sessionId);
        this.sessions.clear();
        this.toolArgs.clear();
        for (const entry of this.pendingPermissions.values()) entry.abort.abort();
        this.pendingPermissions.clear();
        this.pushQueues.clear();
        await this.daemon.close();
    }

    // ─────────── agent requests ───────────

    initialize(params: InitializeRequest): InitializeResponse {
        if (params.protocolVersion < PROTOCOL_VERSION) {
            throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [
                PROTOCOL_VERSION,
            ]);
        }
        return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, embeddedContext: true },
                mcpCapabilities: { http: true, sse: true },
                sessionCapabilities: { close: {} },
            },
            agentInfo: { name: "taco", version: AGENT_VERSION },
        };
    }

    async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
        const cwd = absoluteCwd(params.cwd);
        const mcpServers = toTacoMcpServers(params.mcpServers ?? []);
        try {
            await this.daemon.call("workspace.ensure", { cwd });
            const createParams: CreateSessionParams = {
                workspace: asWorkspaceId(cwd),
                ...(mcpServers.length > 0 ? { ephemeralMcpServers: mcpServers } : {}),
            };
            const created = await this.daemon.call<CreateSessionParams, CreateSessionResult>(
                RPC.sessionCreate,
                createParams,
            );
            if (mcpServers.length > 0 && !mcpServersMounted(created.ephemeralMcpState)) {
                await this.rollback(cwd, created.sessionId);
                throw RequestError.internalError(
                    undefined,
                    "the daemon did not mount the session's MCP servers",
                );
            }
            if (mcpServers.length === 0) {
                // Materialize the harness so configOptions reflect the live
                // model/thinking state. With ephemeral servers, create already
                // attached.
                try {
                    await this.daemon.call(RPC.sessionAttach, {
                        workspace: asWorkspaceId(cwd),
                        sessionId: created.sessionId,
                    });
                } catch (err) {
                    await this.rollback(cwd, created.sessionId);
                    throw err;
                }
            }
            this.attachRefs.set(created.sessionId, cwd);
            const binding: SessionBinding = { cwd, sessionId: created.sessionId };
            this.bind(cwd, created.sessionId, mcpServers.length > 0 ? mcpServers : undefined);
            const configOptions = await this.buildConfigOptions(binding);
            // Emit available_commands_update only after session/new returns the
            // sessionId: ACP clients drop session/update notifications for ids
            // they have not received yet.
            setImmediate(() => {
                if (this.sessions.has(binding.sessionId)) {
                    void this.publishCommands(binding);
                }
            });
            return {
                sessionId: created.sessionId,
                ...(configOptions.length > 0 ? { configOptions } : {}),
            };
        } catch (err) {
            throw toAcpError(err);
        }
    }

    async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
        const cwd = absoluteCwd(params.cwd);
        const sessionId = asSessionId(params.sessionId);
        const mcpServers = toTacoMcpServers(params.mcpServers ?? []);
        try {
            await this.daemon.call("workspace.ensure", { cwd });
            const attached = await this.daemon.call<unknown, SessionAttachResult>(
                RPC.sessionAttach,
                {
                    workspace: asWorkspaceId(cwd),
                    sessionId,
                    ...(mcpServers.length > 0 ? { ephemeralMcpServers: mcpServers } : {}),
                },
            );
            if (mcpServers.length > 0 && !mcpServersMounted(attached.ephemeralMcpState)) {
                throw RequestError.invalidParams(
                    undefined,
                    "the session is already attached without the requested MCP servers; detach it elsewhere and retry",
                );
            }
            this.attachRefs.set(sessionId, cwd);
            try {
                const history = await this.daemon.call<SessionHistoryParams, SessionHistory>(
                    RPC.sessionHistory,
                    { workspace: asWorkspaceId(cwd), sessionId },
                );
                // Bind only after replay: a live push interleaved into the history
                // stream would duplicate or reorder messages the editor already has.
                for (const { update } of historyToUpdates(history.entries, cwd)) {
                    await this.notify(sessionId, update);
                }
                this.bind(cwd, sessionId, mcpServers.length > 0 ? mcpServers : undefined);
                const binding: SessionBinding = { cwd, sessionId };
                await this.publishCommands(binding);
                const configOptions = await this.buildConfigOptions(binding);
                return configOptions.length > 0 ? { configOptions } : {};
            } catch (err) {
                // A failure past the attach would strand the reference and keep
                // the session mounted for an editor that never received it.
                await this.release(sessionId);
                throw err;
            }
        } catch (err) {
            throw toAcpError(err);
        }
    }

    async prompt(params: PromptRequest): Promise<PromptResponse> {
        const binding = this.requireSession(params.sessionId);
        // A detach (daemon restart, desktop detach) drops the session's
        // ephemeral servers. Re-attaching the same list is idempotent while
        // attached and remounts it otherwise.
        await this.ensureMounted(binding);
        // Slash commands are client-typed text; the advertised commands are
        // handled locally so they never reach the model as a chat message.
        const command = parseSlashCommand(params.prompt);
        if (command?.name === "compact" || command?.name === "checkpoints") {
            try {
                return command.name === "compact"
                    ? await this.runCompact(binding, command.args)
                    : await this.runCheckpoints(binding);
            } catch (err) {
                throw toAcpError(err);
            }
        }
        const { text, images } = promptToTaco(params.prompt);
        const promptText =
            command?.name.startsWith("skill:") === true
                ? `Use the skill \`${command.name.slice("skill:".length)}\`${command.args ? `: ${command.args}` : "."}`
                : text;
        const promptParams: PromptParams = {
            workspace: asWorkspaceId(binding.cwd),
            sessionId: binding.sessionId,
            text: promptText,
            ...(images.length > 0 ? { images } : {}),
        };
        let result: PromptResult;
        try {
            result = await this.daemon.call<PromptParams, PromptResult>(
                RPC.sessionPrompt,
                promptParams,
            );
        } catch (err) {
            // A stopped turn is an outcome, not a fault: ACP reports it as the
            // prompt's stop reason instead of an error.
            if (err instanceof RpcRemoteError && err.code === ErrorCodes.Aborted) {
                await this.pushQueues.get(binding.sessionId);
                return { stopReason: "cancelled" };
            }
            throw toAcpError(err);
        }
        await this.pushQueues.get(binding.sessionId);
        const message = result.assistantMessage;
        const response: PromptResponse = { stopReason: stopReason(message) };
        const errorMessage =
            message?.role === "assistant" && message.stopReason === "error"
                ? message.errorMessage
                : undefined;
        const tacoMeta = await this.promptMeta(binding);
        const meta: Record<string, unknown> = { taco: tacoMeta };
        // ACP has no error stop reason; the failure must not disappear.
        if (errorMessage) meta.errorMessage = errorMessage;
        response._meta = meta;
        return response;
    }

    async setConfigOption(
        params: SetSessionConfigOptionRequest,
    ): Promise<SetSessionConfigOptionResponse> {
        const binding = this.requireSession(params.sessionId);
        if (typeof params.value !== "string") {
            throw RequestError.invalidParams(
                undefined,
                `config option ${params.configId} is not a select`,
            );
        }
        const workspace = asWorkspaceId(binding.cwd);
        try {
            if (params.configId === "model") {
                const separator = params.value.indexOf("/");
                if (separator <= 0 || separator === params.value.length - 1) {
                    throw RequestError.invalidParams(
                        undefined,
                        "model value must be provider/model",
                    );
                }
                await this.daemon.call(RPC.sessionSetModel, {
                    workspace,
                    sessionId: binding.sessionId,
                    provider: params.value.slice(0, separator),
                    modelId: params.value.slice(separator + 1),
                });
            } else if (params.configId === "thinkingLevel") {
                await this.daemon.call(RPC.sessionSetThinkingLevel, {
                    workspace,
                    sessionId: binding.sessionId,
                    level: params.value,
                });
            } else {
                throw RequestError.invalidParams(
                    undefined,
                    `unknown config option: ${params.configId}`,
                );
            }
        } catch (err) {
            throw toAcpError(err);
        }
        const configOptions = await this.buildConfigOptions(binding);
        await this.notify(binding.sessionId, {
            sessionUpdate: "config_option_update",
            configOptions,
        });
        return { configOptions };
    }

    async cancel(params: CancelNotification): Promise<void> {
        const binding = this.sessions.get(params.sessionId);
        if (!binding) return;
        this.cancelPendingPermissions(params.sessionId);
        const abortParams: AbortParams = {
            workspace: asWorkspaceId(binding.cwd),
            sessionId: binding.sessionId,
        };
        try {
            await this.daemon.call<AbortParams, AbortResult>(RPC.sessionAbort, abortParams);
        } catch (err) {
            // Cancelling an already-idle turn is not an error worth surfacing.
            this.log(`session/cancel had no effect: ${messageOf(err)}`);
        }
    }

    async closeSession(params: CloseSessionRequest): Promise<void> {
        await this.release(params.sessionId);
        this.forget(params.sessionId);
    }

    // ─────────── slash commands & config options ───────────

    private async runCompact(binding: SessionBinding, args: string): Promise<PromptResponse> {
        const result = await this.daemon.call<unknown, SessionCompactResult>(RPC.sessionCompact, {
            workspace: asWorkspaceId(binding.cwd),
            sessionId: binding.sessionId,
            ...(args ? { customInstructions: args } : {}),
        });
        const text = result.ok
            ? `Context compacted${typeof result.tokensBefore === "number" ? ` (was ~${result.tokensBefore} tokens)` : ""}.`
            : `Compaction failed${result.reason ? `: ${result.reason}` : ""}.`;
        await this.notify(binding.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
        });
        return { stopReason: "end_turn" };
    }

    private async runCheckpoints(binding: SessionBinding): Promise<PromptResponse> {
        const result = await this.daemon.call<unknown, CheckpointsListResult>(RPC.checkpointsList, {
            workspace: asWorkspaceId(binding.cwd),
            sessionId: binding.sessionId,
        });
        const text = !result.enabled
            ? "Checkpoints are not available in this workspace."
            : result.checkpoints.length === 0
              ? "No restore points yet."
              : [
                    "Restore points (newest first):",
                    ...result.checkpoints
                        .slice(0, 20)
                        .map((checkpoint) => `- ${checkpoint.id} — ${checkpoint.label}`),
                ].join("\n");
        await this.notify(binding.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
        });
        return { stopReason: "end_turn" };
    }

    /** Advertise the slash commands this bridge handles locally. */
    private async publishCommands(binding: SessionBinding): Promise<void> {
        try {
            const skills = await this.daemon.call<unknown, SkillsListResult>(RPC.skillsList, {
                workspace: asWorkspaceId(binding.cwd),
            });
            const commands: AvailableCommand[] = [
                {
                    name: "compact",
                    description: "Compact this session's context",
                    input: { hint: "Optional instructions for the summary" },
                },
                { name: "checkpoints", description: "List this session's restore points" },
                ...skills.skills.map((skill) => ({
                    name: `skill:${skill.name}`,
                    description: skill.description || `Run the ${skill.name} skill`,
                    input: { hint: "Arguments for the skill" },
                })),
            ];
            await this.notify(binding.sessionId, {
                sessionUpdate: "available_commands_update",
                availableCommands: commands,
            });
        } catch (err) {
            this.log(`available commands unavailable: ${messageOf(err)}`);
        }
    }

    /** Model + thinking-level selectors; empty when nothing can be read. */
    private async buildConfigOptions(binding: SessionBinding): Promise<SessionConfigOption[]> {
        try {
            const workspace = asWorkspaceId(binding.cwd);
            const [models, info] = await Promise.all([
                this.daemon.call<unknown, SessionListModelsResult>(RPC.sessionListModels, {
                    workspace,
                }),
                this.daemon.call<unknown, SessionContextInfoResult>(RPC.sessionContextInfo, {
                    workspace,
                    sessionId: binding.sessionId,
                }),
            ]);
            const options: SessionConfigOption[] = [];
            if (models.models.length > 0) {
                const values = models.models.map((model) => ({
                    value: `${model.provider}/${model.id}`,
                    name: model.name ?? model.id,
                    description: model.provider,
                }));
                const current = `${info.provider}/${info.modelId}`;
                options.push({
                    type: "select",
                    id: "model",
                    name: "Model",
                    category: "model",
                    currentValue: values.some((value) => value.value === current)
                        ? current
                        : (values[0]?.value ?? ""),
                    options: values,
                });
            }
            if (info.thinkingLevel) {
                options.push({
                    type: "select",
                    id: "thinkingLevel",
                    name: "Thinking level",
                    category: "thought_level",
                    currentValue: info.thinkingLevel,
                    options: THINKING_LEVELS.map((level) => ({ value: level, name: level })),
                });
            }
            return options;
        } catch (err) {
            this.log(`config options unavailable: ${messageOf(err)}`);
            return [];
        }
    }

    /** Best-effort `_meta.taco` snapshot for the prompt result. */
    private async promptMeta(binding: SessionBinding): Promise<Record<string, unknown>> {
        try {
            const info = await this.daemon.call<unknown, SessionContextInfoResult>(
                RPC.sessionContextInfo,
                { workspace: asWorkspaceId(binding.cwd), sessionId: binding.sessionId },
            );
            return {
                model: { provider: info.provider, id: info.modelId },
                contextWindow: info.contextWindow,
                usedTokens: info.usedTokens,
                ratio: info.ratio,
                ...(info.thinkingLevel ? { thinkingLevel: info.thinkingLevel } : {}),
                ...(info.cacheHitRatio !== undefined ? { cacheHitRatio: info.cacheHitRatio } : {}),
            };
        } catch (err) {
            this.log(`prompt meta unavailable: ${messageOf(err)}`);
            return {};
        }
    }

    /** Undo a session whose creation could not be completed. */
    private async rollback(cwd: string, sessionId: TacoSessionId): Promise<void> {
        try {
            await this.daemon.call(RPC.sessionDelete, {
                workspace: asWorkspaceId(cwd),
                sessionId,
            });
        } catch (err) {
            this.log(`session rollback failed: ${messageOf(err)}`);
        }
    }

    // ─────────── daemon pushes ───────────

    private dispatchPush(push: ServerPush): void {
        // A permission prompt can wait minutes for the user; it must not block
        // the same session's streaming updates behind it.
        if (
            push.method === PushMethods.CommandPermissionRequested ||
            push.method === PushMethods.CommandPermissionResolved
        ) {
            void this.routePush(push).catch((err) =>
                this.log(`push handling failed: ${messageOf(err)}`),
            );
            return;
        }
        const sessionId = this.sessionOf(push);
        if (!sessionId) return;
        this.enqueue(sessionId, push);
    }

    /** Append a push to its session's serial queue, preserving daemon order. */
    private enqueue(sessionId: string, push: ServerPush): void {
        const previous = this.pushQueues.get(sessionId) ?? Promise.resolve();
        const next = previous
            .then(() => this.routePush(push))
            .catch((err) => this.log(`push handling failed: ${messageOf(err)}`));
        this.pushQueues.set(sessionId, next);
        void next.finally(() => {
            if (this.pushQueues.get(sessionId) === next) this.pushQueues.delete(sessionId);
        });
    }

    private async routePush(push: ServerPush): Promise<void> {
        switch (push.method) {
            case PushMethods.Event:
                await this.onSessionEvent(push);
                return;
            case PushMethods.ToolCallStart:
                await this.onToolCallStart(push);
                return;
            case PushMethods.ToolCallUpdate:
                await this.onToolCallUpdate(push);
                return;
            case PushMethods.ToolCallEnd:
                await this.onToolCallEnd(push);
                return;
            case PushMethods.TasksUpdated:
                await this.onTasksUpdated(push);
                return;
            case PushMethods.CommandPermissionRequested:
                await this.onPermissionRequested(push);
                return;
            case PushMethods.CommandPermissionResolved: {
                const requestId = (push.params as CommandPermissionResolvedParams).requestId;
                const entry = this.pendingPermissions.get(requestId);
                if (entry) {
                    this.pendingPermissions.delete(requestId);
                    entry.abort.abort();
                }
                return;
            }
            case PushMethods.SessionDeleted:
                if (push.session) this.forget(push.session);
                return;
            default:
                // Process-scoped and IM pushes have no editor-side meaning.
                return;
        }
    }

    private async onSessionEvent(push: ServerPush): Promise<void> {
        const sessionId = this.boundSession(push.session);
        if (!sessionId) return;
        const event = (push.params as EventParams).event;
        if (event.type === "run_end") {
            // An interrupted turn never emits the missing tool_call_end rows.
            this.toolArgs.delete(sessionId);
            return;
        }
        if (event.type !== "message_update") return;
        const sub = event.assistantMessageEvent;
        if (sub?.type !== "text_delta" && sub?.type !== "thinking_delta") return;
        if (typeof sub.delta !== "string" || sub.delta.length === 0) return;
        await this.notify(sessionId, {
            sessionUpdate:
                sub.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk",
            content: { type: "text", text: sub.delta },
        });
    }

    private async onToolCallStart(push: ServerPush): Promise<void> {
        const sessionId = this.boundSession(push.session);
        if (!sessionId) return;
        const binding = this.sessions.get(sessionId);
        const params = push.params as ToolCallStartParams;
        this.toolArgsFor(sessionId).set(params.toolCallId, params.args);
        await this.notify(sessionId, {
            sessionUpdate: "tool_call",
            ...toolCallFromStart(params, binding?.cwd),
        });
    }

    private async onToolCallUpdate(push: ServerPush): Promise<void> {
        const sessionId = this.boundSession(push.session);
        if (!sessionId) return;
        const params = push.params as ToolCallUpdateParams;
        const text = (params.partialResult?.content ?? [])
            .filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text)
            .join("\n");
        if (text.length === 0) return;
        await this.notify(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: params.toolCallId,
            status: "in_progress",
            content: [{ type: "content", content: { type: "text", text } }],
        });
    }

    private async onToolCallEnd(push: ServerPush): Promise<void> {
        const sessionId = this.boundSession(push.session);
        if (!sessionId) return;
        const binding = this.sessions.get(sessionId);
        const params = push.params as ToolCallEndParams;
        const argsByToolCall = this.toolArgs.get(sessionId);
        const args = argsByToolCall?.get(params.toolCallId);
        argsByToolCall?.delete(params.toolCallId);
        await this.notify(sessionId, {
            sessionUpdate: "tool_call_update",
            ...toolCallFromEnd(params, args, binding?.cwd),
        });
    }

    private async onTasksUpdated(push: ServerPush): Promise<void> {
        const params = push.params as TasksUpdatedParams;
        const sessionId = this.boundSession(push.session ?? params.sessionId);
        if (!sessionId) return;
        await this.notify(sessionId, { sessionUpdate: "plan", entries: planFromTasks(params) });
    }

    private async onPermissionRequested(push: ServerPush): Promise<void> {
        const client = this.client;
        if (!client) return;
        const params = push.params as CommandPermissionRequestedParams;
        // A subagent's approval push is routed on the root session; the params
        // still name the child. Match the desktop's routing signal.
        const routeId = params.displaySessionId ?? params.sessionId;
        const sessionId = this.boundSession(routeId);
        if (!sessionId) return;
        const binding = this.sessions.get(sessionId);
        if (!binding) return;

        const abort = new AbortController();
        this.pendingPermissions.set(params.requestId, { sessionId, abort });
        let optionId: string | undefined;
        const request: RequestPermissionRequest = {
            sessionId,
            toolCall: {
                toolCallId: params.toolCallId,
                title: params.text ?? params.command ?? "Approval required",
                kind: "execute",
                status: "pending",
                ...(params.command ? { rawInput: { command: params.command } } : {}),
            },
            options: PERMISSION_OPTIONS,
        };
        try {
            const response = (await client.request(
                methods.client.session.requestPermission,
                request,
                { cancellationSignal: abort.signal, stopWaitingOnCancel: true },
            )) as RequestPermissionResponse;
            optionId =
                response.outcome.outcome === "selected" ? response.outcome.optionId : undefined;
        } catch (err) {
            // The editor went away mid-prompt, or the daemon settled/cancelled
            // it first (which aborted our controller).
            this.pendingPermissions.delete(params.requestId);
            if (!abort.signal.aborted) {
                this.log(`permission prompt failed: ${messageOf(err)}`);
            }
            return;
        }
        // The daemon may have settled the request first (desktop approval,
        // timeout, turn abort) — its resolved push removed the entry, and
        // answering again would double-resolve.
        if (!this.pendingPermissions.delete(params.requestId)) return;

        const approved = optionId === "allow_once" || optionId === "allow_always";
        try {
            await this.daemon.call("commandPermission.resolve", {
                workspace: asWorkspaceId(binding.cwd),
                requestId: params.requestId,
                approved,
                // allow_always stays session-scoped: an editor click must not
                // silently rewrite the user's global taco.json.
                scope: optionId === "allow_always" ? "session" : "once",
            });
        } catch (err) {
            this.log(`permission resolve failed: ${messageOf(err)}`);
        }
    }

    // ─────────── helpers ───────────

    private bind(
        cwd: string,
        sessionId: TacoSessionId,
        mcpServers?: readonly McpServerConfig[],
    ): void {
        this.sessions.set(sessionId, {
            cwd,
            sessionId,
            ...(mcpServers ? { mcpServers } : {}),
        });
    }

    /** Drop every piece of bridge state for a session that is gone. */
    private forget(sessionId: string): void {
        this.sessions.delete(sessionId);
        this.attachRefs.delete(sessionId);
        this.toolArgs.delete(sessionId);
        this.cancelPendingPermissions(sessionId);
    }

    /** Cancel and remove every in-flight editor permission prompt owned by `sessionId`. */
    private cancelPendingPermissions(sessionId: string): void {
        for (const [requestId, entry] of this.pendingPermissions) {
            if (entry.sessionId === sessionId) {
                this.pendingPermissions.delete(requestId);
                entry.abort.abort();
            }
        }
    }

    /**
     * Release this bridge's attach reference. The daemon tears the session
     * down only when no other connection holds it.
     */
    private async release(sessionId: string): Promise<void> {
        const cwd = this.attachRefs.get(sessionId);
        if (cwd === undefined) return;
        this.attachRefs.delete(sessionId);
        try {
            await this.daemon.call(RPC.sessionDetach, {
                workspace: asWorkspaceId(cwd),
                sessionId,
            });
        } catch (err) {
            this.log(`session detach failed: ${messageOf(err)}`);
        }
    }

    /** Ensure the session's own MCP servers are mounted before a turn. */
    private async ensureMounted(binding: SessionBinding): Promise<void> {
        if (!binding.mcpServers || binding.mcpServers.length === 0) return;
        try {
            const attached = await this.daemon.call<unknown, SessionAttachResult>(
                RPC.sessionAttach,
                {
                    workspace: asWorkspaceId(binding.cwd),
                    sessionId: binding.sessionId,
                    ephemeralMcpServers: binding.mcpServers,
                },
            );
            // Another client may own the mount; a turn without the editor's MCP
            // tools must fail rather than run degraded.
            if (!mcpServersMounted(attached.ephemeralMcpState)) {
                throw RequestError.invalidParams(
                    undefined,
                    "the session is already attached without the requested MCP servers; detach it elsewhere and retry",
                );
            }
            this.attachRefs.set(binding.sessionId, binding.cwd);
        } catch (err) {
            throw toAcpError(err);
        }
    }

    private toolArgsFor(sessionId: string): Map<string, unknown> {
        let args = this.toolArgs.get(sessionId);
        if (!args) {
            args = new Map();
            this.toolArgs.set(sessionId, args);
        }
        return args;
    }

    private sessionOf(push: ServerPush): string | undefined {
        if (push.session) return push.session;
        const params = push.params as { sessionId?: unknown } | undefined;
        return typeof params?.sessionId === "string" ? params.sessionId : undefined;
    }

    private requireSession(sessionId: string): SessionBinding {
        const binding = this.sessions.get(sessionId);
        if (!binding) throw RequestError.sessionNotFound(sessionId);
        return binding;
    }

    private boundSession(id: string | undefined): SessionId | undefined {
        if (!id) return undefined;
        return this.sessions.has(id) ? id : undefined;
    }

    private async notify(sessionId: string, update: SessionUpdate): Promise<void> {
        const client = this.client;
        if (!client) return;
        await client.notify(methods.client.session.update, { sessionId, update });
    }
}

const AGENT_VERSION: string = (() => {
    try {
        const pkg = createRequire(import.meta.url)("../package.json") as { version?: unknown };
        return typeof pkg.version === "string" ? pkg.version : "0.0.0";
    } catch {
        return "0.0.0";
    }
})();

function absoluteCwd(cwd: string): string {
    if (!isAbsolute(cwd)) {
        throw RequestError.invalidParams({ cwd }, "cwd must be an absolute path");
    }
    return resolve(cwd);
}

function toAcpError(err: unknown): Error {
    if (err instanceof RpcRemoteError) {
        switch (err.code) {
            case ErrorCodes.InvalidParams:
                return RequestError.invalidParams(err.data, err.message);
            case ErrorCodes.NotFound:
                return RequestError.resourceNotFound(err.message);
            case ErrorCodes.Aborted:
                return RequestError.requestCancelled(err.data, err.message);
            default:
                return RequestError.internalError(err.data, err.message);
        }
    }
    return err instanceof Error ? err : new Error(String(err));
}

function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** `mounted` = this call mounted them; `unchanged` = an identical overlay was already live. */
function mcpServersMounted(state: EphemeralMcpState | undefined): boolean {
    return state === "mounted" || state === "unchanged";
}

interface SlashCommand {
    name: string;
    args: string;
}

/**
 * Recognize a prompt that is exactly one text block of the form `/name args…`.
 * Anything else (images, multiple blocks, no leading slash) is a message.
 */
function parseSlashCommand(blocks: readonly ContentBlock[]): SlashCommand | undefined {
    const block = blocks.length === 1 ? blocks[0] : undefined;
    if (block?.type !== "text") return undefined;
    const match = /^\/([a-zA-Z0-9_:-]+)(?:\s+([\s\S]*))?$/.exec(block.text.trim());
    if (!match?.[1]) return undefined;
    return { name: match[1], args: (match[2] ?? "").trim() };
}
