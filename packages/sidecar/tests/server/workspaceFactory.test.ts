import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { asWorkspaceId } from "@taco-ai/protocol";
import { ImWorkspacePolicyStore } from "../../src/channels/imWorkspacePolicyStore.ts";
import { ExtensionRegistry } from "../../src/extensions/registry.ts";
import { McpScope } from "../../src/mcp/mcpScope.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { WorkspaceFactory } from "../../src/server/workspaceFactory.ts";

test("a failed workspace wiring releases its MCP lease and extensions before retry", async (t) => {
    const cwd = asWorkspaceId(await mkdtemp(join(tmpdir(), "taco-workspace-factory-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const mcpScope = new McpScope();
    const acquire = mcpScope.acquire.bind(mcpScope);
    let releases = 0;
    t.mock.method(mcpScope, "acquire", (...args: Parameters<typeof acquire>) => {
        const lease = acquire(...args);
        return {
            provider: lease.provider,
            release: async () => {
                releases++;
                await lease.release();
            },
        };
    });
    const extensionRegistry = new ExtensionRegistry();
    let disposals = 0;
    extensionRegistry.addWorkspaceActivator("builtin", "test", () => ({
        disposers: [
            () => {
                disposals++;
            },
        ],
    }));
    let fail = true;
    const factory = new WorkspaceFactory({
        getDefaults: () => ({ memoryEnabled: false, mcpServers: [] }),
        providerKeyStore: new ProviderKeyStore({}),
        imPolicyStore: new ImWorkspacePolicyStore(),
        extensionRegistry,
        mcpScope,
        wirePush: () => {
            if (fail) throw new Error("wiring failed");
        },
    });
    await assert.rejects(factory.build(cwd), /wiring failed/);
    assert.deepEqual([releases, disposals], [1, 1]);
    fail = false;
    const runtime = await factory.build(cwd);
    try {
        assert.equal(runtime.scope.key, cwd);
    } finally {
        await runtime.dispose();
    }
    assert.deepEqual([releases, disposals], [2, 2]);
});

test("an MCP lease acquisition failure still disposes already-activated extensions", async (t) => {
    const cwd = asWorkspaceId(await mkdtemp(join(tmpdir(), "taco-workspace-factory-mcp-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const extensionRegistry = new ExtensionRegistry();
    let disposals = 0;
    extensionRegistry.addWorkspaceActivator("builtin", "test", () => ({
        disposers: [
            () => {
                disposals++;
            },
        ],
    }));
    const factory = new WorkspaceFactory({
        getDefaults: () => ({ memoryEnabled: false, mcpServers: [] }),
        providerKeyStore: new ProviderKeyStore({}),
        imPolicyStore: new ImWorkspacePolicyStore(),
        extensionRegistry,
        mcpScope: {
            acquire: () => {
                throw new Error("mcp lease failed");
            },
        },
        wirePush: () => {},
    });
    await assert.rejects(factory.build(cwd), /mcp lease failed/);
    assert.equal(disposals, 1);
});
