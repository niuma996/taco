/**
 * SessionMcpToolRegistry — the per-session MCP overlay the ACP bridge uses
 * (`ephemeralMcpServers`). Verified against fake MCP clients; discovery,
 * collision handling and lease release are the contract.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { McpServerConfig } from "@taco-ai/protocol";
import type { Logger } from "../../src/lib/logger.ts";
import type { McpClientFactory, McpClientHandle } from "../../src/mcp/mcpClient.ts";
import { SessionMcpToolRegistry } from "../../src/mcp/sessionMcpRegistry.ts";
import {
    DefaultDeferredToolRegistry,
    type ToolCandidate,
} from "../../src/runtime/harness/deferredToolRegistry.ts";
import type { TacoTool } from "../../src/tools/index.ts";
import { FakeMcpClient } from "../_helpers/fakeMcpClient.ts";

const silentLogger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
} as unknown as Logger;

function server(id: string, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
    return { id, transport: "stdio", command: "fake", ...overrides };
}

function factoryFrom(handles: Map<string, McpClientHandle>): McpClientFactory {
    return async (cfg) => {
        const handle = handles.get(cfg.id);
        if (!handle) throw new Error(`no handle for ${cfg.id}`);
        return handle;
    };
}

function toolNamed(name: string, label: string): TacoTool {
    return { name, label, description: "" } as unknown as TacoTool;
}

function baseCandidate(name: string): ToolCandidate {
    return {
        name,
        summary: "base",
        loading: "always",
        source: "builtin",
        load: async () => toolNamed(name, "base"),
    };
}

describe("SessionMcpToolRegistry", () => {
    it("mounts every ephemeral tool as resident", async () => {
        const handle = new FakeMcpClient("s", [
            { name: "t1", inputSchema: { type: "object", properties: {} } },
            { name: "t2", inputSchema: { type: "object", properties: {} } },
        ]);
        const registry = new SessionMcpToolRegistry(undefined, [server("s")], {
            log: silentLogger,
            clientFactory: factoryFrom(new Map([["s", handle]])),
        });

        await registry.prepare();

        assert.deepEqual(
            registry.listAlways().map((c) => c.name),
            ["mcp__s__t1", "mcp__s__t2"],
        );
        assert.deepEqual(registry.listDeferred(), []);
        assert.equal((await registry.load("mcp__s__t1"))?.name, "mcp__s__t1");
    });

    it("keeps the workspace candidate when an ephemeral tool would shadow it", async () => {
        const base = new DefaultDeferredToolRegistry({
            candidates: [baseCandidate("mcp__s__t1")],
        });
        const handle = new FakeMcpClient("s", [
            { name: "t1", inputSchema: { type: "object", properties: {} } },
        ]);
        const registry = new SessionMcpToolRegistry(base, [server("s")], {
            log: silentLogger,
            clientFactory: factoryFrom(new Map([["s", handle]])),
        });

        await registry.prepare();

        assert.deepEqual(
            registry.listAlways().map((c) => c.name),
            ["mcp__s__t1"],
        );
        assert.equal((await registry.load("mcp__s__t1"))?.label, "base");
    });

    it("isolates a failing server instead of failing the attach", async () => {
        const registry = new SessionMcpToolRegistry(undefined, [server("down")], {
            log: silentLogger,
            clientFactory: factoryFrom(new Map()),
        });

        await registry.prepare();

        assert.deepEqual(registry.listCandidates(), []);
    });

    it("closes the session's transports on dispose", async () => {
        const handle = new FakeMcpClient("s", [
            { name: "t1", inputSchema: { type: "object", properties: {} } },
        ]);
        const registry = new SessionMcpToolRegistry(undefined, [server("s")], {
            log: silentLogger,
            clientFactory: factoryFrom(new Map([["s", handle]])),
        });
        await registry.prepare();

        await registry.dispose();

        assert.equal(handle.closed, true);
    });
});
