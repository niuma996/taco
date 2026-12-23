/**
 * mcp.* handlers — listServers connects to configured servers (or ids subset), calls listTools and returns per-server connectivity+tools (read-only diagnostic; real calls use session dynamic tools).
 * Skips enabled:false servers without spawning (status 'skipped' avoids spawning stdio processes user turned off; matches discoverMcpTools filter). forceProbe:true overrides skip for UI refresh.
 */

import type {
    McpDeleteConfigResult,
    McpGetConfigResult,
    McpMutateConfigResult,
    McpServerConfig,
    McpServerView,
} from "@taco-ai/protocol";
import { ErrorCodes } from "@taco-ai/protocol";
import {
    readGlobalConfig,
    readMcpServers,
    updateGlobalConfigAsync,
    validateMcpServers,
} from "../../config/config.ts";
import { errorMessage } from "../../lib/errorMessage.ts";
import { createLogger } from "../../lib/logger.ts";
import { createMcpClient, type McpClientFactory } from "../../mcp/mcpClient.ts";
import { type MethodCtx, RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import { mcpServerToView } from "./mcpView.ts";

/**
 * probeMcpServers — probes MCP servers in parallel via injectable clientFactory (production createMcpClient), returning connectivity+tool list per server. Failures isolated to per-server error view; skipDisabled short-circuits enabled:false to skipped without calling clientFactory.
 */
export async function probeMcpServers(
    allServers: readonly McpServerConfig[],
    clientFactory: McpClientFactory,
    skipDisabled = true,
): Promise<McpServerView[]> {
    const results = await Promise.all(
        allServers.map(async (s): Promise<McpServerView> => {
            if (skipDisabled && s.enabled === false) {
                return {
                    id: s.id,
                    transport: s.transport,
                    status: "skipped",
                    toolCount: 0,
                    tools: [],
                };
            }
            try {
                const handle = await clientFactory(s);
                try {
                    const tools = await handle.listTools();
                    // Closing after a successful probe is housekeeping, not a
                    // signal of anything wrong. If close() throws (e.g. the
                    // remote already hung up), we still want to report
                    // {status: "ok"} — the probe data is valid.
                    await handle.close().catch(() => undefined);
                    return {
                        id: s.id,
                        transport: s.transport,
                        status: "ok",
                        toolCount: tools.length,
                        tools: tools.map((t) => t.name),
                    };
                } catch (innerErr) {
                    // listTools can throw after the transport handshake
                    // succeeded; without this the stdio child / HTTP socket
                    // outlives the probe. close() is idempotent.
                    await handle.close().catch(() => undefined);
                    throw innerErr;
                }
            } catch (err) {
                return {
                    id: s.id,
                    transport: s.transport,
                    status: "error",
                    toolCount: 0,
                    tools: [],
                    connectError: errorMessage(err),
                };
            }
        }),
    );
    return results;
}

export function registerMcpHandlers(): void {
    registerMethod(
        "mcpListServers",
        false,
        async ({
            params,
        }: MethodCtx<{ ids?: string[]; forceProbe?: boolean }, false>): Promise<{
            servers: McpServerView[];
        }> => {
            const cfg = readGlobalConfig();
            const allServers: McpServerConfig[] = cfg.mcpServers ?? [];
            const targetIds = params.ids;
            const servers =
                targetIds !== undefined
                    ? allServers.filter((s) => targetIds.includes(s.id))
                    : allServers;

            return {
                servers: await probeMcpServers(
                    servers,
                    (s) => createMcpClient(s, createLogger("mcp.listServers")),
                    !params.forceProbe,
                ),
            };
        },
    );

    registerMethod("mcpGetConfig", false, async ({ params }): Promise<McpGetConfigResult> => {
        return { config: requireServerConfig(readMcpServers(), params.id) };
    });

    registerMethod(
        "mcpCreateConfig",
        false,
        async ({ params, server }): Promise<McpMutateConfigResult> => {
            // validateMcpServers throws a plain Error on malformed input
            // (duplicate id, bad transport, invalid url, ...) — map it to a
            // contract error here so clients see invalid_params, not internal.
            try {
                await updateGlobalConfigAsync((current) => ({
                    mcpServers: validateMcpServers(
                        [...(current.mcpServers ?? []), params.config],
                        "mcp.createConfig",
                    ),
                }));
                // New workspace builds use the saved config; existing toolsets stay live.
                await server?.reloadMcpServers?.();
                return { server: mcpServerToView(params.config), requiresRestart: false };
            } catch (e) {
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    e instanceof Error ? e.message : String(e),
                );
            }
        },
    );

    registerMethod(
        "mcpUpdateConfig",
        false,
        async ({ params, server }): Promise<McpMutateConfigResult> => {
            if (typeof params?.id !== "string" || params.id.length === 0) {
                throw new RpcHandlerError(ErrorCodes.InvalidParams, "id is required");
            }
            if (!params.patch || typeof params.patch !== "object") {
                throw new RpcHandlerError(ErrorCodes.InvalidParams, "patch is required");
            }
            // Same malformed-input mapping as mcp.createConfig — a bad patch
            // (e.g. duplicate id against another server) must surface as
            // invalid_params rather than internal.
            try {
                const next = await updateGlobalConfigAsync((current) => {
                    const servers = current.mcpServers ?? [];
                    const target = requireServerConfig(servers, params.id);
                    const merged = { ...target, ...params.patch, id: params.id };
                    return {
                        mcpServers: validateMcpServers(
                            servers.map((s) => (s.id === params.id ? merged : s)),
                            "mcp.updateConfig",
                        ),
                    };
                });
                await server?.reloadMcpServers?.();
                return {
                    server: mcpServerToView(requireServerConfig(next.mcpServers ?? [], params.id)),
                    requiresRestart: false,
                };
            } catch (e) {
                if (e instanceof RpcHandlerError) throw e;
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    e instanceof Error ? e.message : String(e),
                );
            }
        },
    );

    registerMethod(
        "mcpDeleteConfig",
        false,
        async ({ params, server }): Promise<McpDeleteConfigResult> => {
            if (typeof params?.id !== "string" || params.id.length === 0) {
                throw new RpcHandlerError(ErrorCodes.InvalidParams, "id is required");
            }
            await updateGlobalConfigAsync((current) => {
                const servers = current.mcpServers ?? [];
                requireServerConfig(servers, params.id);
                return { mcpServers: servers.filter((s) => s.id !== params.id) };
            });
            await server?.reloadMcpServers?.();
            return { deleted: params.id, requiresRestart: false };
        },
    );
}

/**
 * Find a server by id in the configured list or throw `not_found`. Centralized
 * so get/update/delete share one lookup + error contract.
 */
function requireServerConfig(servers: readonly McpServerConfig[], id: string): McpServerConfig {
    const found = servers.find((s) => s.id === id);
    if (!found) throw new RpcHandlerError(ErrorCodes.NotFound, `mcp server not found: ${id}`);
    return found;
}
