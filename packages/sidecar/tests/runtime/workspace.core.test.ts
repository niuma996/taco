/**
 * WorkspaceRuntime — extension integration, session/execution cwd split,
 * default-model fallback, and channel path privacy.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { asWorkspaceId, type CustomProviderConfig } from "@taco-ai/protocol";
import { filterToolsForAgent } from "../../src/agents/filterTools.ts";
import type { ImWorkspacePolicy } from "../../src/channels/imWorkspacePolicy.ts";
import { activateExtensions } from "../../src/extensions/activation.ts";
import { createExtensionApi } from "../../src/extensions/extensionApi.ts";
import { ExtensionRegistry } from "../../src/extensions/registry.ts";
import { LocalMemoryStore } from "../../src/memory/local/store.ts";
import { buildSystemPrompt } from "../../src/prompts/buildSystemPrompt.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { WorkspaceRuntime, type WorkspaceRuntimeOptions } from "../../src/runtime/workspace.ts";
import { fileAccessOf } from "../../src/tools/fileAccess.ts";
import type { TacoTool } from "../../src/tools/index.ts";
import { createWorkspaceScope } from "../../src/workspace/workspaceScope.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

let tmpDirCore: string;

const fakeTool = (name: string): TacoTool =>
    ({
        name,
        label: name,
        description: "fake",
        parameters: {},
        async execute() {
            return { content: [{ type: "text", text: "" }], details: {} };
        },
    }) as unknown as TacoTool;

const silentLogger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
};

const makeRegistry = (tools: TacoTool[], prompts: Array<{ prepend?: string; append?: string }>) => {
    const r = new ExtensionRegistry();
    const api = createExtensionApi(
        {
            name: "fixture",
            version: "0.0.1",
            apiVersion: "1",
            permissions: ["tools", "systemPrompt"],
        },
        r,
        silentLogger,
    );
    for (const t of tools) api.registerTool(t);
    for (const p of prompts) api.registerSystemPrompt(p);
    return r;
};

describe("WorkspaceRuntime ↔ extensions integration", () => {
    before(() => {
        tmpDirCore = mkdtempSync(join(tmpdir(), "taco-ws-reg-"));
    });

    after(() => {
        rmSync(tmpDirCore, { recursive: true, force: true });
    });

    it("applies extension tools to this.tools (no longer dropped by constructor order)", async () => {
        const registry = makeRegistry([fakeTool("ext-tool")], []);
        const extensions = await activateExtensions(registry, { cwd: tmpDirCore });
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirCore),
            tools: [fakeTool("builtin-tool")],
            extensions,
        });
        const names = ws.tools.map((t) => t.name);
        assert.ok(names.includes("ext-tool"), `expected ext-tool, got: ${JSON.stringify(names)}`);
        assert.ok(
            names.includes("builtin-tool"),
            `expected builtin-tool, got: ${JSON.stringify(names)}`,
        );
    });

    it("adds extension candidates to the deferred registry with attribution", async () => {
        const registry = makeRegistry([], []);
        const api = createExtensionApi(
            {
                name: "lazy-fixture",
                version: "0.0.1",
                apiVersion: "1",
                permissions: ["tools"],
            },
            registry,
            silentLogger,
        );
        api.registerToolCandidate({
            name: "extDeferred",
            summary: "deferred extension tool",
            loading: "deferred",
            load: async () => fakeTool("extDeferred"),
        });
        api.registerToolCandidate({
            name: "extAlways",
            summary: "always-loaded extension tool",
            loading: "always",
            load: async () => fakeTool("extAlways"),
        });
        const extensions = await activateExtensions(registry, { cwd: tmpDirCore });
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirCore),
            tools: [],
            extensions,
        });

        assert.deepEqual(
            ws.toolRegistry.listDeferred().map((candidate) => candidate.name),
            ["extDeferred"],
        );
        assert.deepEqual(
            ws.toolRegistry.listAlways().map((candidate) => candidate.name),
            ["extAlways"],
        );
        assert.equal(ws.toolRegistry.listCandidates()[0]?.source, "extension");
        assert.equal(ws.toolRegistry.listCandidates()[0]?.extensionName, "lazy-fixture");
        assert.equal((await ws.toolRegistry.load("extDeferred"))?.name, "extDeferred");
    });

    it("keeps same-named tool declarations independent between workspaces", async () => {
        const registry = makeRegistry([], []);
        const otherCwd = join(tmpDirCore, "other");
        registry.addWorkspaceActivator("external", "fixture", ({ cwd }) => ({
            toolCandidates: [
                {
                    name: "fixture",
                    candidate: {
                        name: "workspaceFileCandidate",
                        summary: "workspace file candidate",
                        loading: "deferred",
                        fileAccess:
                            cwd === otherCwd ? { reads: [{ key: "input" }] } : { write: "output" },
                        load: async () => fakeTool("workspaceFileCandidate"),
                    },
                },
            ],
        }));
        const create = async (cwd: string) =>
            new WorkspaceRuntime({
                providerKeyStore: new ProviderKeyStore({}),
                cwd: asWorkspaceId(cwd),
                tools: [],
                extensions: await activateExtensions(registry, { cwd }),
            });
        const first = await create(tmpDirCore);
        const second = await create(otherCwd);
        try {
            const access = (ws: WorkspaceRuntime) =>
                fileAccessOf("workspaceFileCandidate", ws.fileAccess.resolver);
            assert.deepEqual(access(first), { write: "output" });
            assert.deepEqual(access(second), { reads: [{ key: "input" }] });
            // A workspace without the extension sees no declaration at all.
            assert.equal(fileAccessOf("workspaceFileCandidate"), undefined);
        } finally {
            await second.dispose();
            await first.dispose();
        }
    });

    it("disposes the workspace extension scope with the runtime", async () => {
        const registry = new ExtensionRegistry();
        let disposed = 0;
        const api = createExtensionApi(
            {
                name: "workspace-dispose-fixture",
                version: "0.0.1",
                apiVersion: "1",
                permissions: ["lifecycle"],
            },
            registry,
            silentLogger,
        );
        api.registerWorkspaceActivator(() => ({
            disposers: [
                () => {
                    disposed++;
                },
            ],
        }));
        const extensions = await activateExtensions(registry, { cwd: tmpDirCore });
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirCore),
            tools: [],
            extensions,
        });
        await ws.dispose();
        await extensions.dispose();
        assert.equal(disposed, 1);
    });

    it("extension tool with same name overrides base tool (no duplicate in harness)", async () => {
        const registry = makeRegistry([fakeTool("shared")], []);
        const extensions = await activateExtensions(registry, { cwd: tmpDirCore });
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirCore),
            tools: [fakeTool("shared")],
            extensions,
        });
        const shared = ws.tools.filter((t) => t.name === "shared");
        assert.equal(
            shared.length,
            1,
            `must be exactly 1 'shared' tool, got: ${JSON.stringify(shared.map((t) => t.name))}`,
        );
    });

    it("two extensions registering the same tool name do not produce duplicates (design §4.3)", async () => {
        const r = new ExtensionRegistry();
        const apiA = createExtensionApi(
            { name: "ext-a", version: "0.0.1", apiVersion: "1", permissions: ["tools"] },
            r,
            silentLogger,
        );
        const apiB = createExtensionApi(
            { name: "ext-b", version: "0.0.1", apiVersion: "1", permissions: ["tools"] },
            r,
            silentLogger,
        );
        apiA.registerTool(fakeTool("dup"));
        apiB.registerTool(fakeTool("dup"));
        const extensions = await activateExtensions(r, { cwd: tmpDirCore });
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirCore),
            tools: [fakeTool("builtin-only")],
            extensions,
        });
        const dups = ws.tools.filter((t) => t.name === "dup");
        assert.equal(
            dups.length,
            1,
            `must be exactly 1 'dup' tool, got: ${JSON.stringify(ws.tools.map((t) => t.name))}`,
        );
    });

    it("applies extension systemPrompt contributors (no longer dropped by constructor order)", async () => {
        const registry = makeRegistry([], [{ append: "FROM-EXT" }]);
        const extensions = await activateExtensions(registry, { cwd: tmpDirCore });
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirCore),
            tools: [fakeTool("x")],
            extensions,
        });
        assert.ok(
            ws.systemPrompt.includes("FROM-EXT"),
            `expected system prompt to contain extension contribution; sample: ${ws.systemPrompt.slice(-200)}`,
        );
    });
});

const DEFAULT_POLICY: ImWorkspacePolicy = {
    tools: { fsTools: "deny", shell: "deny" },
    commands: { mode: "ask" },
    executionDir: { mode: "shared" },
};
const SHELL_ALLOW_POLICY: ImWorkspacePolicy = {
    tools: { fsTools: "deny", shell: "allow" },
    commands: { mode: "ask" },
    executionDir: { mode: "shared" },
};

function makeRuntime(
    opts: Partial<Omit<WorkspaceRuntimeOptions, "cwd" | "scope">> & {
        executionCwd?: string;
    } = {},
): WorkspaceRuntime {
    const scratch = mkdtempSync(join(tmpdir(), "ws-cwd-scratch-"));
    const sessionsRoot = mkdtempSync(join(tmpdir(), "ws-cwd-sessions-"));
    const { executionCwd, ...runtimeOptions } = opts;
    return new WorkspaceRuntime({
        providerKeyStore: new ProviderKeyStore({}),
        scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c1"), scratch, executionCwd),
        sessionsRoot,
        ...runtimeOptions,
    });
}

describe("WorkspaceRuntime sessionCwd / executionCwd split", () => {
    it("sessionCwd is the scope storage dir and defaults executionCwd to the same dir", () => {
        const ws = makeRuntime();
        assert.equal(ws.sessionCwd, ws.scope.sessionCwd);
        assert.equal(ws.sessionCwd, ws.executionCwd); // default: same dir
    });

    it("executionCwd overrides env.cwd and defaults to sessionCwd when absent", () => {
        const exec = mkdtempSync(join(tmpdir(), "ws-cwd-exec-"));
        const ws = makeRuntime({ executionCwd: exec });
        assert.equal(ws.executionCwd, exec);
        assert.equal(ws.env.cwd, exec);
        assert.notEqual(ws.sessionCwd, ws.executionCwd); // storage identity unchanged
        const defaulted = makeRuntime();
        assert.equal(defaulted.executionCwd, defaulted.sessionCwd);
    });

    it("applies the policy to the assembled tool set", () => {
        const denied = makeRuntime({ imPolicy: DEFAULT_POLICY });
        const deniedNames = denied.tools.map((t) => t.name);
        for (const tool of ["read", "write", "edit", "grep", "glob", "shell"]) {
            assert.ok(!deniedNames.includes(tool), `expected ${tool} removed under default policy`);
        }

        const allowed = makeRuntime({ imPolicy: SHELL_ALLOW_POLICY });
        const allowedNames = allowed.tools.map((t) => t.name);
        assert.ok(allowedNames.includes("shell"), "expected shell present under shell: allow");
        assert.ok(!allowedNames.includes("read"), "expected read still removed");
    });

    it("an IM scope defaults to denying filesystem and shell tools without an explicit policy", () => {
        const ws = makeRuntime();
        const names = ws.tools.map((t) => t.name);
        for (const tool of ["read", "write", "edit", "grep", "glob", "shell"]) {
            assert.ok(!names.includes(tool), `expected ${tool} removed`);
        }
    });

    // Core security assertion of the design: a subagent may only ever receive
    // the intersection of the parent's ALREADY-FILTERED toolset and its own
    // whitelist. An agent definition asking for `shell` explicitly must still
    // come back empty when the workspace policy denies it.
    it("a subagent cannot recover a tool the workspace policy denied", () => {
        const ws = makeRuntime({ imPolicy: DEFAULT_POLICY });
        assert.ok(!ws.tools.some((t) => t.name === "shell"));
        assert.ok(!ws.agentSpawner.getTools().some((t) => t.name === "shell"));

        const explicit = filterToolsForAgent(
            ws.agentSpawner.getTools() as never,
            ["shell", "read", "grep"],
            1,
        );
        assert.deepEqual(
            explicit.map((t) => t.name),
            [],
            "whitelisting shell must not resurrect it",
        );

        const inheritAll = filterToolsForAgent(ws.agentSpawner.getTools() as never, undefined, 1);
        assert.ok(!inheritAll.some((t) => t.name === "shell"));
    });

    it("a subagent does receive a tool the policy allows", () => {
        const ws = makeRuntime({ imPolicy: SHELL_ALLOW_POLICY });
        const child = filterToolsForAgent(ws.agentSpawner.getTools() as never, ["shell"], 1);
        assert.deepEqual(
            child.map((t) => t.name),
            ["shell"],
        );
    });

    it("IM memory uses its route identity regardless of executionCwd", () => {
        const exec = mkdtempSync(join(tmpdir(), "ws-cwd-exec2-"));
        const ws = makeRuntime({ executionCwd: exec });
        // Shared scratch and custom execution paths must not define chat identity.
        const probe = (ws as unknown as { memoryStore: { _workspaceId: string } }).memoryStore;
        assert.equal(probe._workspaceId, ws.workspaceKey);
    });
});

/**
 * WorkspaceRuntime — default model resolution policy.
 *
 * A configured default can stop resolving whenever the catalog moves under it:
 * the provider is deleted, or the model is removed from a provider's list (an
 * extra dropped, a static hidden, a custom provider's list edited). The
 * constructor and the hot-reload path used to disagree on what to do about that
 * — construction returned undefined (every session.create then failed with
 * "no model configured", a message that points at the wrong thing) while
 * hot-reload silently kept the previous value (looked fine, broke on the next
 * restart). Both now fall back to the first catalog model.
 *
 * A cleared API key is NOT one of these: the model still resolves and the
 * failure surfaces per-request as "Provider is not configured", so the test
 * file deliberately excludes that case.
 *
 * Run: cd packages/sidecar && pnpm exec tsx --test tests/runtime/workspace.core.test.ts
 */

const RELAY: CustomProviderConfig = {
    id: "custom:relay",
    name: "Relay",
    api: "chatcomplete",
    baseUrl: "https://relay.example/v1",
    models: [{ id: "relay-fast" }],
};

describe("WorkspaceRuntime — default model resolution", () => {
    const tmpDirDefaultModel = useTempTacoHome("defaultmodel");

    function makeWorkspace(
        defaultModel?: string,
        defaultProvider?: string,
        customProviders?: readonly CustomProviderConfig[],
    ): WorkspaceRuntime {
        return new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(tmpDirDefaultModel),
            defaultModel,
            defaultProvider,
            customProviders,
        });
    }

    it("uses the configured default when it resolves", () => {
        const ws = makeWorkspace("relay-fast", RELAY.id, [RELAY]);
        assert.equal(ws.defaultModel?.id, "relay-fast");
        assert.equal(ws.defaultModel?.provider, RELAY.id);
    });

    it("falls back to the first catalog model when the provider is gone", () => {
        // The exact regression: defaultProvider named a deleted custom provider.
        const ws = makeWorkspace("relay-fast", "custom:deleted", []);
        assert.ok(ws.defaultModel, "a stale default must not leave the workspace without a model");
        assert.notEqual(ws.defaultModel?.provider, "custom:deleted");
    });

    it("falls back when the model was removed from a live provider's list", () => {
        const ws = makeWorkspace("relay-gone", RELAY.id, [RELAY]);
        assert.ok(ws.defaultModel);
        assert.notEqual(ws.defaultModel?.id, "relay-gone");
    });

    it("still falls back to the first catalog model when no default is configured", () => {
        const ws = makeWorkspace(undefined, undefined, [RELAY]);
        assert.ok(ws.defaultModel);
    });

    it("setDefaultModel applies the same fallback instead of keeping a stale value", () => {
        const ws = makeWorkspace("relay-fast", RELAY.id, [RELAY]);
        const before = ws.defaultModel?.id;
        assert.equal(before, "relay-fast");

        // Hot-reload pointing at a provider that no longer exists.
        ws.setDefaultModel("relay-fast", "custom:deleted");
        assert.ok(ws.defaultModel, "must not fall through to undefined");
        assert.notEqual(ws.defaultModel?.provider, "custom:deleted");
    });

    it("setDefaultModel re-resolves the same id after the provider qualifier is dropped", () => {
        // What the desktop's delete path now writes: defaultProvider cleared,
        // defaultModel kept — the cross-provider search finds it again.
        const ws = makeWorkspace("relay-fast", RELAY.id, [RELAY]);
        ws.setDefaultModel("relay-fast", undefined);
        assert.equal(ws.defaultModel?.id, "relay-fast");
        assert.equal(ws.defaultModel?.provider, RELAY.id);
    });
});

/**
 * IM/third-party channel path-privacy propagation.
 *
 * Regression guard: the workspace derives `isIm` once and must hand it to BOTH
 * the parent system prompt and the AgentSpawner, which rebuilds every subagent
 * prompt. A child that missed the flag would receive the default path-semantics
 * block (absolute-path example, "absolute paths are accepted") and no
 * `<channel_safety>` section, then relay full filesystem paths back through the
 * channel. The parent-only assertions passed while that gap was live, so these
 * tests deliberately reach into the spawner's inherited state.
 *
 * Run: pnpm --filter @taco-ai/sidecar test
 */

/** The flag the spawner inherits from the workspace and replays into child prompts. */
function inheritedHideWorkspacePath(ws: WorkspaceRuntime): boolean | undefined {
    return (ws.agentSpawner as unknown as { hideWorkspacePath: boolean | undefined })
        .hideWorkspacePath;
}

const ABSOLUTE_PATH_EXAMPLE = "/Users/me/project/src/foo.ts";

describe("IM workspace withholds the path from parent and children alike", () => {
    let sessionsRoot: string;
    let localCwd: string;
    let im: WorkspaceRuntime;
    let local: WorkspaceRuntime;

    before(() => {
        sessionsRoot = mkdtempSync(join(tmpdir(), "taco-chansafe-sessions-"));
        localCwd = mkdtempSync(join(tmpdir(), "taco-chansafe-local-"));
        im = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c1"), sessionsRoot),
            sessionsRoot,
        });
        local = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            cwd: asWorkspaceId(localCwd),
            sessionsRoot,
        });
    });

    after(async () => {
        await im.dispose();
        await local.dispose();
        rmSync(sessionsRoot, { recursive: true, force: true });
        rmSync(localCwd, { recursive: true, force: true });
    });

    it("parent prompt on an IM workspace carries channel_safety and no absolute example", () => {
        assert.ok(im.systemPrompt.includes("<channel_safety>"));
        assert.ok(!im.systemPrompt.includes(ABSOLUTE_PATH_EXAMPLE));
    });

    it("spawner inherits hideWorkspacePath so rebuilt child prompts keep the guard", () => {
        const hideWorkspacePath = inheritedHideWorkspacePath(im);
        assert.equal(hideWorkspacePath, true, "child rebuild must see the IM flag");

        // Replay what agentSpawner does with the inherited flag.
        const child = buildSystemPrompt({
            tools: [{ name: "read" }],
            hideWorkspacePath,
            sessionKind: { role: "subagent", depth: 1 },
        });
        assert.ok(child.includes("<channel_safety>"), "child needs the channel_safety block");
        assert.ok(
            !child.includes(ABSOLUTE_PATH_EXAMPLE),
            "child must not see the absolute example",
        );
        assert.ok(child.includes("Never echo a full filesystem path back to the user"));
    });

    it("filesystem workspace keeps the default path semantics for parent and children", () => {
        assert.ok(!local.systemPrompt.includes("<channel_safety>"));
        assert.ok(local.systemPrompt.includes(ABSOLUTE_PATH_EXAMPLE));
        assert.ok(!inheritedHideWorkspacePath(local), "local workspace must not set the IM flag");
    });

    it("gates IM associated_workspaces paths until fsTools or shell is allowed", async () => {
        const policy = {
            tools: {
                fsTools: "deny" as "deny" | "read-only" | "allow",
                shell: "deny" as "deny" | "allow",
            },
            executionDir: { mode: "per-chat" as const },
            commands: { mode: "ask" as const },
        };
        const gated = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c2"), sessionsRoot),
            sessionsRoot,
            resolveImPolicy: () => policy,
            resolveAssociations: () => ({ roots: [localCwd], entries: [{ path: localCwd }] }),
        });
        const getSessionAssociatedRoots = (
            gated.sessionRegistry as unknown as {
                getAssociatedRoots?: () => readonly string[];
            }
        ).getAssociatedRoots;
        const getSessionAssociatedContext = (
            gated.sessionRegistry as unknown as {
                getAssociatedWorkspacesContext?: (sessionId: string) => {
                    mode: string;
                    roots: readonly string[];
                };
            }
        ).getAssociatedWorkspacesContext;
        assert.ok(getSessionAssociatedRoots);
        assert.ok(getSessionAssociatedContext);
        try {
            assert.deepEqual(
                getSessionAssociatedRoots(),
                [],
                "deny+deny suppresses filesystem paths in session context",
            );
            assert.deepEqual(
                getSessionAssociatedContext("any"),
                { mode: "names-only", roots: [localCwd] },
                "IM deny+deny exposes names-only awareness without paths",
            );
            assert.deepEqual(
                gated.associatedRoots(),
                [localCwd],
                "workspace-level association remains available for memory",
            );
            policy.tools.fsTools = "read-only";
            assert.deepEqual(
                getSessionAssociatedRoots(),
                [localCwd],
                "fsTools read-only exposes roots for reading",
            );
            assert.deepEqual(getSessionAssociatedContext("any"), {
                mode: "labeled-paths",
                roots: [localCwd],
            });
            policy.tools.fsTools = "allow";
            assert.deepEqual(
                getSessionAssociatedRoots(),
                [localCwd],
                "fsTools allow exposes roots",
            );
            assert.deepEqual(getSessionAssociatedContext("any"), {
                mode: "labeled-paths",
                roots: [localCwd],
            });
            policy.tools.fsTools = "deny";
            policy.tools.shell = "allow";
            assert.deepEqual(getSessionAssociatedRoots(), [localCwd], "shell allow exposes roots");
            assert.deepEqual(getSessionAssociatedContext("any"), {
                mode: "labeled-paths",
                roots: [localCwd],
            });
        } finally {
            await gated.dispose();
        }
    });

    it("uses channel associated-workspace modes only for bot im-bridge sessions", async () => {
        const botPolicy = {
            fsTools: "deny" as "deny" | "read-only" | "allow",
            shell: "deny" as "deny" | "allow",
            subagents: "deny" as "deny" | "allow",
        };
        const botWs = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(asWorkspaceId("bot://helper"), sessionsRoot),
            sessionsRoot,
            resolveBotProfile: () => ({
                id: "helper",
                name: "Helper",
                handle: "helper",
                description: "",
                toolsPolicy: botPolicy,
                inheritGlobalMemory: false,
                inheritGlobalInstructions: false,
                archived: false,
                createdAt: 0,
                updatedAt: 0,
            }),
            resolveAssociations: () => ({ roots: [localCwd], entries: [{ path: localCwd }] }),
        });
        const getContext = (
            botWs.sessionRegistry as unknown as {
                getAssociatedWorkspacesContext?: (sessionId: string) => {
                    mode: string;
                    roots: readonly string[];
                };
            }
        ).getAssociatedWorkspacesContext;
        assert.ok(getContext);
        try {
            assert.deepEqual(getContext("im-bridge-wecom-1"), {
                mode: "names-only",
                roots: [localCwd],
            });
            assert.deepEqual(getContext("desktop-dm-1"), {
                mode: "paths",
                roots: [],
            });
            botPolicy.fsTools = "read-only";
            assert.deepEqual(getContext("im-bridge-wecom-1"), {
                mode: "labeled-paths",
                roots: [localCwd],
            });
            assert.deepEqual(getContext("desktop-dm-1"), {
                mode: "paths",
                roots: [localCwd],
            });
        } finally {
            await botWs.dispose();
        }
    });

    it("derives chatType and chatId for IM workspaces in getImChannelContext", async () => {
        const resolveImChannel = (channelId: string) => ({ type: "wecom", channelId });
        const groupWs = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(
                asWorkspaceId("im://wecom-1/zhangsan/wrGroup9"),
                sessionsRoot,
            ),
            sessionsRoot,
            resolveImChannel,
        });
        const singleWs = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(
                asWorkspaceId("im://wecom-1/zhangsan/zhangsan"),
                sessionsRoot,
            ),
            sessionsRoot,
            resolveImChannel,
        });
        const explicitSingleWs = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(asWorkspaceId("im://feishu-1/ou_user/oc_dm"), sessionsRoot),
            sessionsRoot,
            resolveImChannel,
            resolveImChatType: () => "single",
        });
        try {
            const groupCtx = (
                groupWs.sessionRegistry as unknown as {
                    getImChannelContext?: () => {
                        type: string;
                        channelId: string;
                        chatType?: string;
                        chatId?: string;
                    };
                }
            ).getImChannelContext?.();
            const singleCtx = (
                singleWs.sessionRegistry as unknown as {
                    getImChannelContext?: () => {
                        type: string;
                        channelId: string;
                        chatType?: string;
                        chatId?: string;
                    };
                }
            ).getImChannelContext?.();
            const explicitSingleCtx = (
                explicitSingleWs.sessionRegistry as unknown as {
                    getImChannelContext?: () => {
                        type: string;
                        channelId: string;
                        chatType?: string;
                        chatId?: string;
                    };
                }
            ).getImChannelContext?.();
            assert.deepEqual(groupCtx, {
                type: "wecom",
                channelId: "wecom-1",
                chatType: "group",
                chatId: "wrGroup9",
            });
            assert.deepEqual(singleCtx, {
                type: "wecom",
                channelId: "wecom-1",
                chatType: "single",
                chatId: "zhangsan",
            });
            assert.deepEqual(explicitSingleCtx, {
                type: "wecom",
                channelId: "feishu-1",
                chatType: "single",
                chatId: "oc_dm",
            });
        } finally {
            await groupWs.dispose();
            await singleWs.dispose();
            await explicitSingleWs.dispose();
        }
    });
});

describe("IM memory context", () => {
    useTempTacoHome("im-memory-context");

    it("isolates chats sharing one channel scratch directory and ignores ambiguous legacy topics", async () => {
        const shared = mkdtempSync(join(tmpdir(), "taco-memory-shared-scratch-"));
        const topic = {
            id: "private-note",
            name: "Private note",
            description: "Private preference",
            type: "user" as const,
            content: "Only for Alice",
            createdAt: "2026-11-10T00:00:00.000Z",
        };
        const legacy = new LocalMemoryStore();
        legacy.initialize(shared);
        await legacy.appendEntry({ ...topic, id: "ambiguous-legacy-note" });
        const create = (route: string) =>
            new WorkspaceRuntime({
                providerKeyStore: new ProviderKeyStore({}),
                scope: createWorkspaceScope(asWorkspaceId(route), shared),
                sessionsRoot: shared,
            });
        const alice = create("im://mock-1/alice/chat");
        const bob = create("im://mock-1/bob/chat");
        const otherChat = create("im://mock-1/alice/other-chat");
        try {
            await alice.memoryStore.appendEntry(topic);
            assert.equal(bob.memoryStore.getTopic(topic.id), undefined);
            assert.equal(otherChat.memoryStore.getTopic(topic.id), undefined);
            assert.doesNotMatch(
                await bob.memoryContextStore.buildMemoryBlock(),
                /private-note|ambiguous-legacy-note/,
            );
            assert.doesNotMatch(
                await alice.memoryContextStore.buildMemoryBlock(),
                /ambiguous-legacy-note/,
            );
            assert.equal(legacy.getTopic("ambiguous-legacy-note")?.content, topic.content);
            const reopened = create("im://mock-1/alice/chat");
            try {
                assert.equal(reopened.memoryStore.getTopic(topic.id)?.content, topic.content);
            } finally {
                await reopened.dispose();
            }
        } finally {
            await Promise.all([alice.dispose(), bob.dispose(), otherChat.dispose()]);
            rmSync(shared, { recursive: true, force: true });
        }
    });

    it("resolves opted-in system memory from the live workspace registry", async () => {
        const sessionsRoot = mkdtempSync(join(tmpdir(), "taco-im-memory-sessions-"));
        const projectRoot = mkdtempSync(join(tmpdir(), "taco-memory-project-"));
        const otherChannelRoot = join(sessionsRoot, "channel-b", "scratch");
        const topic = {
            id: "registered-note",
            name: "Registered note",
            description: "Project memory",
            type: "project" as const,
            content: "Shared",
            createdAt: "2026-11-10T00:00:00.000Z",
        };
        const project = new LocalMemoryStore();
        project.initialize(projectRoot);
        await project.appendEntry(topic);
        const otherChannel = new LocalMemoryStore();
        otherChannel.initialize(otherChannelRoot);
        await otherChannel.appendEntry({ ...topic, id: "private-channel-note" });
        let roots = [projectRoot];
        const workspace = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c1"), sessionsRoot),
            sessionsRoot,
            imPolicy: { ...DEFAULT_POLICY, memory: { inheritManagedGlobal: true } },
            resolveManagedGlobalMemoryRoots: () => roots,
        });
        try {
            const block = await workspace.memoryContextStore.buildMemoryBlock();
            assert.match(block, /registered-note/);
            assert.doesNotMatch(block, /private-channel-note/);
            roots = [];
            assert.doesNotMatch(
                await workspace.memoryContextStore.buildMemoryBlock(),
                /registered-note/,
            );
        } finally {
            await workspace.dispose();
            rmSync(sessionsRoot, { recursive: true, force: true });
            rmSync(projectRoot, { recursive: true, force: true });
        }
    });

    it("injects associated workspace memory without changing the current store", async () => {
        const sessionsRoot = mkdtempSync(join(tmpdir(), "taco-im-memory-sessions-"));
        const workspaceRoot = mkdtempSync(join(tmpdir(), "taco-im-memory-workspace-"));
        const associatedEntry = {
            id: "linked-decision",
            name: "Linked decision",
            description: "A decision from the associated workspace",
            type: "project" as const,
            content: "Use the linked workspace convention.",
            createdAt: "2026-11-10T00:00:00.000Z",
        };
        const associated = new LocalMemoryStore();
        associated.initialize(workspaceRoot);
        await associated.appendEntry(associatedEntry);

        const workspace = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c1"), sessionsRoot),
            sessionsRoot,
            resolveAssociations: () => ({
                roots: [workspaceRoot],
                entries: [{ path: workspaceRoot }],
            }),
        });
        try {
            const block = await workspace.memoryContextStore.buildMemoryBlock();
            assert.match(block, /Associated workspace memory/);
            assert.match(block, /linked-decision/);
            assert.equal(workspace.memoryStore.getTopic("linked-decision"), undefined);
        } finally {
            await workspace.dispose();
            rmSync(sessionsRoot, { recursive: true, force: true });
            rmSync(workspaceRoot, { recursive: true, force: true });
        }
    });
});

// Regression: `<available_skills>` printed each skill's absolute host path
// into IM prompts, though the default IM policy strips read and shell — so the
// path could not be used, only leaked to the channel's third party.
describe("skills catalog withholds host paths when the session cannot read files", () => {
    const skill = {
        name: "deploy",
        description: "Ship it",
        filePath: "/Users/someone/.taco/skills/deploy/SKILL.md",
        baseDir: "/Users/someone/.taco/skills/deploy",
        content: "body",
        disableModelInvocation: false,
        sourceInfo: {},
    };
    let sessionsRoot: string;
    let localCwd: string;
    const built: WorkspaceRuntime[] = [];

    before(() => {
        sessionsRoot = mkdtempSync(join(tmpdir(), "taco-chansafe-skills-"));
        localCwd = mkdtempSync(join(tmpdir(), "taco-chansafe-skills-local-"));
    });

    after(async () => {
        for (const ws of built) await ws.dispose();
        rmSync(sessionsRoot, { recursive: true, force: true });
        rmSync(localCwd, { recursive: true, force: true });
    });

    function make(extra: Record<string, unknown>): WorkspaceRuntime {
        const ws = new WorkspaceRuntime({
            providerKeyStore: new ProviderKeyStore({}),
            sessionsRoot,
            resources: { skills: [skill], prompts: [] },
            ...extra,
        } as unknown as ConstructorParameters<typeof WorkspaceRuntime>[0]);
        built.push(ws);
        return ws;
    }

    it("drops location on the default IM policy but keeps the skill listed", () => {
        const ws = make({
            scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c1"), sessionsRoot),
        });
        assert.ok(ws.systemPrompt.includes("<name>deploy</name>"));
        assert.ok(!ws.systemPrompt.includes("<location>"));
        assert.ok(!ws.systemPrompt.includes("/Users/someone"));
    });

    it("keeps location when an IM policy grants file tools", () => {
        const ws = make({
            scope: createWorkspaceScope(asWorkspaceId("im://mock-1/u1/c1"), sessionsRoot),
            imPolicy: { tools: { fsTools: "allow", shell: "deny" }, commands: { mode: "ask" } },
        });
        assert.ok(ws.systemPrompt.includes("<location>"));
    });

    it("keeps location for a local workspace", () => {
        const ws = make({ cwd: asWorkspaceId(localCwd) });
        assert.ok(ws.systemPrompt.includes("<location>"));
    });
});

describe("workspace store injection", () => {
    useTempTacoHome("taco-workspace-stores-");
    it("borrows injected stores without reinitializing or disposing them", async () => {
        const { CheckpointStore } = await import("../../src/checkpoints/store.ts");
        const memory = new LocalMemoryStore();
        memory.initialize("injected-memory-identity");
        const checkpoint = new CheckpointStore("injected-checkpoint-identity");
        const options: WorkspaceRuntimeOptions & {
            stores: { memory: LocalMemoryStore; checkpoint: InstanceType<typeof CheckpointStore> };
        } = {
            cwd: asWorkspaceId("/injected-runtime"),
            providerKeyStore: new ProviderKeyStore({}),
            stores: { memory, checkpoint },
        };
        const runtime = new WorkspaceRuntime(options);
        try {
            assert.equal(runtime.memoryStore, memory);
            assert.equal(runtime.checkpointStore, checkpoint);
            assert.equal(
                (memory as unknown as { _workspaceId: string })._workspaceId,
                "injected-memory-identity",
            );
        } finally {
            await runtime.dispose();
        }
        await memory.appendEntry({
            id: "still-usable",
            name: "Still usable",
            description: "borrowed",
            type: "project",
            content: "kept",
            createdAt: new Date().toISOString(),
        });
        assert.equal(memory.getTopic("still-usable")?.content, "kept");
    });
});

describe("workspace configuration injection", () => {
    const home = useTempTacoHome("taco-workspace-config-");
    it("uses injected sources for authoring guidance and refreshed parent instructions", async () => {
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const { resolveWorkspaceConfigSources } = await import(
            "../../src/config/workspaceConfigSources.ts"
        );
        const configCwd = join(home, "config-source");
        mkdirSync(configCwd, { recursive: true });
        writeFileSync(join(configCwd, "CLAUDE.md"), "Injected project rules");
        const configSources = resolveWorkspaceConfigSources(configCwd);
        const options: WorkspaceRuntimeOptions & { configSources: typeof configSources } = {
            cwd: asWorkspaceId(home),
            providerKeyStore: new ProviderKeyStore({}),
            configSources,
        };
        const runtime = new WorkspaceRuntime(options);
        try {
            assert.ok(runtime.skillAuthoringGuidance.includes(configSources.skillDirs[0].path));
            assert.ok(runtime.parentInstructionsBlock.includes("Injected project rules"));
            writeFileSync(join(configCwd, "CLAUDE.md"), "Updated injected rules");
            runtime.updateInstructionsConfig({ enabled: true });
            assert.ok(runtime.parentInstructionsBlock.includes("Updated injected rules"));
        } finally {
            await runtime.dispose();
        }
    });
});
