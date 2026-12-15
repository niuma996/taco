/**
 * Pure ACP ↔ Taco translations — no I/O, so each mapping is unit-testable.
 *
 * ACP types come from @agentclientprotocol/sdk; Taco payload shapes come from
 * @taco-ai/protocol. Anything deliberately lossy (dropping an unsupported
 * content block, folding a plan status) is commented where it happens.
 */

import { resolve } from "node:path";
import {
    type McpServer as AcpMcpServer,
    type ContentBlock,
    type PlanEntry,
    RequestError,
    type SessionUpdate,
    type StopReason,
    type ToolCall,
    type ToolCallContent,
    type ToolCallLocation,
    type ToolCallUpdate,
    type ToolKind,
} from "@agentclientprotocol/sdk";
import type {
    AgentMessage,
    ImageInput,
    McpServerConfig,
    ProtocolContentBlock,
    SessionHistoryEntry,
    TaskItem,
    TasksUpdatedParams,
    ToolCallEndParams,
    ToolCallStartParams,
} from "@taco-ai/protocol";

// ─────────── MCP servers ───────────

/** ACP names are free-form; Taco server ids are the tool-name prefix and must match ^[a-zA-Z0-9_-]+$. */
function mcpServerId(name: string, taken: Set<string>): string {
    const base =
        name
            .replace(/[^a-zA-Z0-9_-]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .slice(0, 32) || "mcp";
    let id = base;
    let suffix = 2;
    while (taken.has(id)) id = `${base.slice(0, 28)}_${suffix++}`;
    taken.add(id);
    return id;
}

/**
 * Convert the session's ACP `mcpServers` into Taco configs. SSE has no Taco
 * transport, so a single unsupported server fails the whole request by name —
 * silently dropping it would leave the model without tools the user configured.
 */
export function toTacoMcpServers(servers: readonly AcpMcpServer[]): McpServerConfig[] {
    const unsupported = servers
        .filter((s): s is Extract<AcpMcpServer, { type: "sse" }> => "type" in s && s.type === "sse")
        .map((s) => s.name);
    if (unsupported.length > 0) {
        throw RequestError.invalidParams(
            { unsupported },
            `unsupported MCP transport (sse): ${unsupported.join(", ")}`,
        );
    }
    const taken = new Set<string>();
    return servers.map((server): McpServerConfig => {
        const id = mcpServerId(server.name, taken);
        // The stdio variant is the only one without a `type` discriminant.
        if ("command" in server) {
            return {
                id,
                transport: "stdio",
                command: server.command,
                args: server.args,
                env: pickEnv(server.env),
            };
        }
        return {
            id,
            transport: "http",
            url: server.url,
            headers: pickHeaders(server.headers),
        };
    });
}

function pickEnv(env: readonly { name: string; value: string }[]): Record<string, string> {
    return Object.fromEntries(env.map((e) => [e.name, e.value]));
}

function pickHeaders(headers: readonly { name: string; value: string }[]): Record<string, string> {
    return Object.fromEntries(headers.map((h) => [h.name, h.value]));
}

// ─────────── prompt content ───────────

export interface TacoPrompt {
    text: string;
    images: ImageInput[];
}

/**
 * Flatten ACP prompt blocks into one text turn plus image inputs. `resource`
 * and `resource_link` become inline text context: the model needs the content,
 * and the bridge cannot stage an attachment from bytes it only holds in memory.
 */
export function promptToTaco(blocks: readonly ContentBlock[]): TacoPrompt {
    const parts: string[] = [];
    const images: ImageInput[] = [];
    for (const block of blocks) {
        switch (block.type) {
            case "text":
                parts.push(block.text);
                break;
            case "image":
                images.push({ type: "image", data: block.data, mimeType: block.mimeType });
                break;
            case "resource_link": {
                const title = block.title ?? block.name;
                parts.push(`[resource ${title}] ${block.uri}`);
                break;
            }
            case "resource": {
                const resource = block.resource;
                if ("text" in resource) {
                    parts.push(`<resource uri="${resource.uri}">\n${resource.text}\n</resource>`);
                } else {
                    parts.push(`[binary resource ${resource.uri}]`);
                }
                break;
            }
            case "audio":
                // ACP audio is optional and Taco's prompt accepts text + images.
                parts.push("[audio content omitted]");
                break;
        }
    }
    return { text: parts.join("\n\n").trim(), images };
}

// ─────────── tool calls ───────────

const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
    read: "read",
    edit: "edit",
    write: "edit",
    shell: "execute",
    grep: "search",
    glob: "search",
};

function toolKind(toolName: string | undefined): ToolKind {
    return (toolName && TOOL_KINDS[toolName]) || "other";
}

function pathFromArgs(args: unknown, cwd?: string): string | undefined {
    if (!args || typeof args !== "object") return undefined;
    const raw = (args as { path?: unknown }).path;
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    return cwd ? resolve(cwd, raw) : raw;
}

function contentText(result: { content?: Array<{ type?: string; text?: string }> } | undefined) {
    const text = (result?.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
    return text.length > 0 ? text : undefined;
}

function contentBlock(text: string): ToolCallContent {
    return { type: "content", content: { type: "text", text } };
}

/** Wire `session.tool_call_start` into an ACP tool_call entry. */
export function toolCallFromStart(params: ToolCallStartParams, cwd?: string): ToolCall {
    const title = params.toolName ?? "Tool call";
    const path = pathFromArgs(params.args, cwd);
    const call: ToolCall = {
        toolCallId: params.toolCallId,
        title,
        kind: toolKind(params.toolName),
        status: "in_progress",
    };
    if (params.toolName !== undefined) call.name = params.toolName;
    if (params.args !== undefined) call.rawInput = params.args;
    if (path !== undefined) call.locations = [{ path }];
    return call;
}

/**
 * Wire `session.tool_call_end` into a terminal ACP tool_call_update.
 *
 * `edit` results carry a structured unified diff, but ACP wants old/new text;
 * the exact texts ride on the tool's *arguments* (`edits[]`), so the diff is
 * rebuilt from them rather than parsed back out of the patch string. `write`
 * is emitted as locations only: its details cannot tell a new file from an
 * overwrite, and ACP's `oldText: null` would claim the former.
 */
export function toolCallFromEnd(
    params: ToolCallEndParams,
    args: unknown,
    cwd?: string,
): ToolCallUpdate {
    const update: ToolCallUpdate = {
        toolCallId: params.toolCallId,
        status: params.isError ? "failed" : "completed",
    };
    const text = contentText(params.result);
    const path = pathFromArgs(args, cwd);
    const content: ToolCallContent[] = [];

    if (
        params.toolName === "edit" &&
        !params.isError &&
        path !== undefined &&
        args &&
        typeof args === "object"
    ) {
        const edits = (args as { edits?: unknown }).edits;
        if (Array.isArray(edits)) {
            for (const edit of edits) {
                if (
                    edit &&
                    typeof edit === "object" &&
                    typeof edit.oldText === "string" &&
                    typeof edit.newText === "string"
                ) {
                    content.push({
                        type: "diff",
                        path,
                        oldText: edit.oldText,
                        newText: edit.newText,
                    });
                }
            }
        }
    }
    if (text !== undefined) content.push(contentBlock(text));
    if (content.length > 0) update.content = content;

    const details = params.result?.details as { firstChangedLine?: unknown } | undefined;
    const line =
        typeof details?.firstChangedLine === "number" ? details.firstChangedLine : undefined;
    if (path !== undefined) {
        const location: ToolCallLocation = line !== undefined ? { path, line } : { path };
        update.locations = [location];
    }
    return update;
}

// ─────────── plans & stop reasons ───────────

const PLAN_STATUS: Readonly<Record<TaskItem["status"], PlanEntry["status"]>> = {
    pending: "pending",
    in_progress: "in_progress",
    completed: "completed",
    // ACP v1 has no failed status; a failed task is terminal, like completed.
    failed: "completed",
};

/** Tasks list → ACP plan. An empty active list clears the client's checklist. */
export function planFromTasks(params: TasksUpdatedParams): PlanEntry[] {
    return (params.active?.tasks ?? []).map((task) => ({
        content: task.content,
        priority: "medium",
        status: PLAN_STATUS[task.status],
    }));
}

export function stopReason(message: AgentMessage | null): StopReason {
    if (message?.role !== "assistant") return "end_turn";
    switch (message.stopReason) {
        case "aborted":
            return "cancelled";
        case "length":
            return "max_tokens";
        // "error" is a provider failure, not the model refusing; ACP has no
        // error stop reason, so the turn ends normally and the bridge ships
        // `errorMessage` in the response's `_meta` instead. "deferred" means
        // the provider is still working, but the prompt RPC has already
        // returned, so the turn ends here as well.
        default:
            return "end_turn";
    }
}

// ─────────── history replay ───────────

export interface HistoryUpdate {
    update: SessionUpdate;
}

function textBlocksToUpdates(
    prefix: "user_message_chunk" | "agent_message_chunk",
    content: string | ProtocolContentBlock[],
): HistoryUpdate[] {
    const blocks =
        typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    const updates: HistoryUpdate[] = [];
    for (const block of blocks) {
        if (block.type === "text" && block.text.length > 0) {
            updates.push({
                update: { sessionUpdate: prefix, content: { type: "text", text: block.text } },
            });
        } else if (block.type === "image" && prefix === "user_message_chunk") {
            updates.push({
                update: {
                    sessionUpdate: prefix,
                    content: { type: "image", data: block.data, mimeType: block.mimeType },
                },
            });
        }
    }
    return updates;
}

/**
 * Convert persisted transcript entries into replay updates for `session/load`.
 *
 * Tool results are folded into their tool_call status rather than replayed as
 * their own rows — ACP renders a call and its outcome as one entry. Entries
 * whose payload is not an AgentMessage (runtime bookkeeping) are skipped.
 */
export function historyToUpdates(
    entries: readonly SessionHistoryEntry[],
    cwd?: string,
): HistoryUpdate[] {
    const messages = entries
        .filter((e) => e.type === "message")
        .map((e) => e.payload as AgentMessage)
        .filter((m): m is AgentMessage => !!m && typeof m === "object" && "role" in m);
    const results = new Map(
        messages.filter((m) => m.role === "toolResult").map((m) => [m.toolCallId, m] as const),
    );

    const updates: HistoryUpdate[] = [];
    for (const message of messages) {
        if (message.role === "user") {
            updates.push(...textBlocksToUpdates("user_message_chunk", message.content));
            continue;
        }
        if (message.role === "toolResult") continue;
        for (const block of message.content) {
            if (block.type === "text") {
                updates.push(...textBlocksToUpdates("agent_message_chunk", [block]));
            } else if (block.type === "thinking" && !block.redacted && block.thinking.length > 0) {
                updates.push({
                    update: {
                        sessionUpdate: "agent_thought_chunk",
                        content: { type: "text", text: block.thinking },
                    },
                });
            } else if (block.type === "toolCall") {
                const result = results.get(block.id);
                const path = pathFromArgs(block.arguments, cwd);
                const update: HistoryUpdate = {
                    update: {
                        sessionUpdate: "tool_call",
                        toolCallId: block.id,
                        title: block.name,
                        kind: toolKind(block.name),
                        status: result ? (result.isError ? "failed" : "completed") : "pending",
                        name: block.name,
                        rawInput: block.arguments,
                        ...(path !== undefined ? { locations: [{ path }] } : {}),
                    },
                };
                updates.push(update);
                const text = contentText(result);
                if (result && text !== undefined) {
                    updates.push({
                        update: {
                            sessionUpdate: "tool_call_update",
                            toolCallId: block.id,
                            status: result.isError ? "failed" : "completed",
                            content: [contentBlock(text)],
                        },
                    });
                }
            }
        }
    }
    return updates;
}
