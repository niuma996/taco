/**
 * Per-session overlay over a workspace tool registry: adds the tools of an
 * ephemeral MCP lease (the ACP client's `mcpServers` for one session) without
 * touching the workspace's shared registry or `taco.json`.
 *
 * The overlay owns the lease — dispose() closes the child transports. It never
 * disposes the base registry, which outlives every session.
 */

import type { McpServerConfig } from "@taco-ai/protocol";
import type { Logger } from "../lib/logger.ts";
import {
    CompositeDeferredToolRegistry,
    DefaultDeferredToolRegistry,
    type DeferredToolRegistry,
    type ToolCandidate,
} from "../runtime/harness/deferredToolRegistry.ts";
import type { McpClientFactory } from "./mcpClient.ts";
import { createPrivateMcpLease, type McpProviderLease } from "./mcpScope.ts";

export interface SessionMcpRegistryOptions {
    log: Logger;
    /** Test seam; production discovery uses createMcpClient. */
    clientFactory?: McpClientFactory;
}

export class SessionMcpToolRegistry implements DeferredToolRegistry {
    private readonly base: DeferredToolRegistry;
    private readonly lease: McpProviderLease;
    private composite?: CompositeDeferredToolRegistry;
    private preparePromise?: Promise<void>;

    constructor(
        base: DeferredToolRegistry | undefined,
        servers: readonly McpServerConfig[],
        options: SessionMcpRegistryOptions,
    ) {
        this.base = base ?? new DefaultDeferredToolRegistry({ candidates: [] });
        this.lease = createPrivateMcpLease({
            servers,
            log: options.log,
            ...(options.clientFactory ? { clientFactory: options.clientFactory } : {}),
        });
    }

    get resolveExtensionFileAccess() {
        return this.base.resolveExtensionFileAccess;
    }

    declareResidentToolNames(names: Iterable<string>): void {
        this.base.declareResidentToolNames?.(names);
    }

    listCandidates(): readonly ToolCandidate[] {
        return (this.composite ?? this.base).listCandidates();
    }

    listDeferred(): readonly ToolCandidate[] {
        return (this.composite ?? this.base).listDeferred();
    }

    listAlways(): readonly ToolCandidate[] {
        return (this.composite ?? this.base).listAlways();
    }

    async load(name: string) {
        return (this.composite ?? this.base).load(name);
    }

    async prepare(): Promise<void> {
        this.preparePromise ??= this.buildComposite();
        try {
            await this.preparePromise;
        } catch (error) {
            // A failed discovery must not poison every later attempt.
            this.preparePromise = undefined;
            throw error;
        }
    }

    private async buildComposite(): Promise<void> {
        await this.base.prepare?.();
        await this.lease.provider.ready();
        // Every ephemeral tool is resident from session start. The
        // `<deferred_tools>` catalog in the system prompt is baked per
        // workspace, not per session, so a deferred session-only candidate
        // could never be advertised to the model — and an ACP client's MCP
        // servers are expected usable from the first turn.
        const candidates: ToolCandidate[] = this.lease.provider.candidates().map((candidate) => ({
            ...candidate,
            loading: "always",
        }));
        const composite = new CompositeDeferredToolRegistry(this.base, candidates);
        this.composite = composite;
        await composite.prepare();
    }

    async dispose(): Promise<void> {
        await this.lease.release();
    }
}
