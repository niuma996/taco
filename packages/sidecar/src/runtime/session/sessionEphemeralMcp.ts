/**
 * Session-scoped ephemeral MCP overlay lifecycle manager for `SessionRegistry`.
 *
 * Manages per-attach `SessionMcpToolRegistry` overlays (such as the ACP
 * bridge's IDE-supplied `mcpServers`), default cwd normalization, idempotent
 * re-attach matching, and safe teardown on detach.
 */

import { existsSync } from "node:fs";
import type { McpServerConfig, SessionId } from "@taco-ai/protocol";
import { createLogger } from "../../lib/logger.ts";
import { stableJson } from "../../lib/stableJson.ts";
import { SessionMcpToolRegistry } from "../../mcp/sessionMcpRegistry.ts";
import type { DeferredToolRegistry } from "../harness/deferredToolRegistry.ts";

const log = createLogger("sidecar.sessionRegistry");

export interface EphemeralMcpLease {
    readonly registry: SessionMcpToolRegistry;
    readonly servers: readonly McpServerConfig[];
}

export class SessionEphemeralMcpManager {
    /**
     * Session-scoped MCP overlays (the ACP bridge's per-session `mcpServers`).
     * Their lifetime is the attach, not the workspace: transports close on detach.
     */
    private readonly registries = new Map<SessionId, SessionMcpToolRegistry>();
    /** The server list each live overlay was built from, for idempotent re-attach. */
    private readonly servers = new Map<SessionId, readonly McpServerConfig[]>();

    constructor(
        private readonly baseRegistry: DeferredToolRegistry | undefined,
        private readonly executionCwd: string,
    ) {}

    has(sessionId: SessionId): boolean {
        return this.registries.has(sessionId);
    }

    mount(sessionId: SessionId, lease: EphemeralMcpLease): void {
        this.registries.set(sessionId, lease.registry);
        this.servers.set(sessionId, lease.servers);
    }

    take(sessionId: SessionId): SessionMcpToolRegistry | undefined {
        const registry = this.registries.get(sessionId);
        this.registries.delete(sessionId);
        this.servers.delete(sessionId);
        return registry;
    }

    /** True when the session's live overlay was built from exactly this server list. */
    serversMatch(sessionId: SessionId, servers: readonly McpServerConfig[]): boolean {
        const mounted = this.servers.get(sessionId);
        return mounted !== undefined && sameServerList(mounted, this.withDefaultCwd(servers));
    }

    /**
     * Build and warm the session-scoped MCP overlay. Discovery runs before the
     * harness is constructed so always-loaded ephemeral tools join the initial
     * toolset instead of being pruned as missing.
     */
    async prepare(
        servers: readonly McpServerConfig[] | undefined,
    ): Promise<EphemeralMcpLease | undefined> {
        if (!servers || servers.length === 0) return undefined;
        const normalized = this.withDefaultCwd(servers);
        const registry = new SessionMcpToolRegistry(this.baseRegistry, normalized, { log });
        try {
            await registry.prepare();
        } catch (error) {
            await registry.dispose().catch(() => undefined);
            throw error;
        }
        return { registry, servers: normalized };
    }

    warnIfIgnored(sessionId: SessionId, servers: readonly McpServerConfig[] | undefined): void {
        if (!servers || servers.length === 0) return;
        // Re-attaching the same list is the bridge's idempotent "make sure my
        // servers are still mounted" path — not something to warn about.
        if (this.serversMatch(sessionId, servers)) return;
        log.warn(
            `session ${sessionId} is already attached; ephemeral MCP servers from this request are ignored`,
        );
    }

    /**
     * A workspace directory that no longer exists must not make every stdio
     * child fail with ENOENT — default to the execution cwd, matching the
     * workspace registry.
     */
    private withDefaultCwd(servers: readonly McpServerConfig[]): McpServerConfig[] {
        const usableCwd = existsSync(this.executionCwd) ? this.executionCwd : undefined;
        return servers.map((server) =>
            server.cwd === undefined && usableCwd !== undefined
                ? { ...server, cwd: usableCwd }
                : server,
        );
    }
}

/** Compare two ephemeral server lists regardless of object key insertion order. */
function sameServerList(a: readonly McpServerConfig[], b: readonly McpServerConfig[]): boolean {
    return stableJson(a) === stableJson(b);
}
