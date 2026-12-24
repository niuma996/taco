/**
 * ModelRegistry — pi-native semantics: all providers are resident in the catalog
 * and do not change when keys are added or cleared. Availability is computed
 * lazily at read time via listConfiguredProviders (key-based); the catalog
 * itself stays stable.
 *
 * Run: cd packages/sidecar && pnpm exec tsx --test tests/runtime/modelRegistry.test.ts
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import { asSessionId, type WorkspaceId } from "@taco-ai/protocol";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { buildCustomProvider } from "../../src/runtime/models/customProvider.ts";
import {
    type BuiltinProviderEntry,
    ModelRegistry,
    resolveProvider,
    resolveProviderEndpoint,
} from "../../src/runtime/models/modelRegistry.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import type { Api, Model, Provider } from "../../src/runtime/pi/types.ts";
import { JsonlSessionRepo, uuidv7 } from "../../src/runtime/pi/values.ts";
import { SessionRegistry } from "../../src/runtime/session/sessionRegistry.ts";

/**
 * Build a minimal stub Provider by hand. Real `createProvider` requires many
 * Model fields that aren't needed to test ModelRegistry's setProvider /
 * getModels flow. `as unknown as Provider` bypasses the full Provider type.
 */
function stubProvider(providerId: string, modelId: string): Provider {
    const model: Model<Api> = {
        id: modelId,
        name: modelId,
        api: "openai-responses",
        provider: providerId,
        baseUrl: "https://stub.example.com",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 4096,
        maxTokens: 1024,
    };
    return {
        id: providerId,
        name: providerId,
        auth: {
            apiKey: {
                name: `${providerId} test key`,
                resolve: async () => ({
                    auth: { apiKey: "stub-key-1234567890" },
                    source: "test-stub",
                }),
            },
        },
        getModels: () => [model],
        stream: () => {
            throw new Error("stub stream must not be called");
        },
        streamSimple: () => {
            throw new Error("stub streamSimple must not be called");
        },
    } as unknown as Provider;
}

let cwd: string;
let sessionsRoot: string;
let env: NodeExecutionEnv;
let repo: JsonlSessionRepo;
let models: ReturnType<typeof createModels>;

beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "taco-mr-cwd-"));
    sessionsRoot = mkdtempSync(join(tmpdir(), "taco-mr-sessions-"));
    env = new NodeExecutionEnv({ cwd });
    repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
    models = createModels();
});

afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(sessionsRoot, { recursive: true, force: true });
});

function makeSessionRegistry(): SessionRegistry {
    return new SessionRegistry({
        cwd: cwd as WorkspaceId,
        repo,
        sessionsRoot,
        env,
        models,
        getSystemPrompt: () => "test",
        tools: [],
        resources: {},
        streamOptions: {},
        spawnSubagent: async () => ({
            subSessionId: asSessionId("stub"),
            resultText: "",
            isError: true,
        }),
        spawnSkillSubagent: async () => ({ subSessionId: "", resultText: "", isError: true }),
        availableAgentTypes: [],
        skills: [],
        getToolContext: () => ({ env, workspace: cwd as WorkspaceId }),
    });
}

const STUBS: BuiltinProviderEntry[] = [
    { id: "stub-a", name: "Stub A", factory: () => stubProvider("stub-a", "model-a") },
    { id: "stub-b", name: "Stub B", factory: () => stubProvider("stub-b", "model-b") },
];

describe("BUILTIN_PROVIDER_FACTORIES additions", () => {
    it("registers kimi-coding and xiaomi with chatcomplete endpoints", () => {
        const kimi = resolveProvider("kimi-coding", []);
        assert.equal(kimi?.id, "kimi-coding");
        assert.ok(kimi?.getModels().some((m) => m.id === "k3.1-pro"));
        assert.deepEqual(resolveProviderEndpoint("kimi-coding", []), {
            baseUrl: "https://api.kimi.com/coding/v1",
            api: "chatcomplete",
        });

        const xiaomi = resolveProvider("xiaomi", []);
        assert.equal(xiaomi?.id, "xiaomi");
        assert.ok(xiaomi?.getModels().some((m) => m.id === "mimo-v2.6-flash"));
        assert.deepEqual(resolveProviderEndpoint("xiaomi", []), {
            baseUrl: "https://api.xiaomimimo.com/v1",
            api: "chatcomplete",
        });
    });

    it("resolves google to the gemini catalog discovery api", () => {
        assert.deepEqual(resolveProviderEndpoint("google", []), {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "gemini",
        });
    });
});

describe("ModelRegistry — pi-native all-resident catalog", () => {
    it("registers ALL providers regardless of key presence", () => {
        // Only stub-a's key is configured, but both providers are resident in the catalog.
        const store = new ProviderKeyStore({ "stub-a": "key-a-1234567890" });
        new ModelRegistry({
            models,
            sessionRegistry: makeSessionRegistry(),
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        const providers = models.getModels().map((m) => m.provider);
        assert.ok(providers.includes("stub-a"), "stub-a resident");
        assert.ok(providers.includes("stub-b"), "stub-b resident even without key");
    });

    it("catalog does NOT change when a key is added or cleared", () => {
        const store = new ProviderKeyStore({});
        new ModelRegistry({
            models,
            sessionRegistry: makeSessionRegistry(),
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        // Adding / clearing keys does not touch the catalog (pi-native: key only affects lazy resolution at request time).
        store.update({ "stub-a": "key-a-1234567890" });
        assert.deepEqual(
            models
                .getModels()
                .map((m) => m.provider)
                .sort(),
            ["stub-a", "stub-b"],
        );
        store.update({ "stub-a": "" });
        assert.deepEqual(
            models
                .getModels()
                .map((m) => m.provider)
                .sort(),
            ["stub-a", "stub-b"],
        );
    });

    it("listConfiguredProviders marks configured by key presence", () => {
        const store = new ProviderKeyStore({ "stub-a": "key-a-1234567890" });
        const mr = new ModelRegistry({
            models,
            sessionRegistry: makeSessionRegistry(),
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        const list = mr.listConfiguredProviders();
        assert.equal(list.length, 2);
        const a = list.find((p) => p.id === "stub-a");
        const b = list.find((p) => p.id === "stub-b");
        assert.equal(a?.configured, true);
        assert.equal(a?.name, "Stub A");
        assert.equal(a?.models.length, 1);
        assert.equal(a?.models[0].id, "model-a");
        assert.equal(b?.configured, false, "stub-b has no key");
        assert.equal(b?.models.length, 1, "but its models are still listed");
    });

    it("listConfiguredProviders reflects a key added at runtime (no catalog change)", () => {
        const store = new ProviderKeyStore({});
        const mr = new ModelRegistry({
            models,
            sessionRegistry: makeSessionRegistry(),
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        assert.equal(
            mr.listConfiguredProviders().every((p) => !p.configured),
            true,
        );
        store.update({ "stub-b": "key-b-1234567890" });
        const b = mr.listConfiguredProviders().find((p) => p.id === "stub-b");
        assert.equal(b?.configured, true);
    });

    it("listAvailableModels returns all resident models; filters by provider", () => {
        const store = new ProviderKeyStore({});
        const mr = new ModelRegistry({
            models,
            sessionRegistry: makeSessionRegistry(),
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        assert.equal(mr.listAvailableModels().length, 2);
        const onlyA = mr.listAvailableModels("stub-a");
        assert.equal(onlyA.length, 1);
        assert.equal(onlyA[0].provider, "stub-a");
    });

    it("setSessionModel throws when session not attached", async () => {
        const store = new ProviderKeyStore({ "stub-a": "key-a-1234567890" });
        const mr = new ModelRegistry({
            models,
            sessionRegistry: makeSessionRegistry(),
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        const id = uuidv7();
        await assert.rejects(
            () => mr.setSessionModel(asSessionId(id), "stub-a", "model-a"),
            /not attached/,
        );
    });

    it("setSessionModel throws on unknown model when session is attached", async () => {
        const store = new ProviderKeyStore({ "stub-a": "key-a-1234567890" });
        const defaultModel = stubProvider("stub-a", "model-a").getModels()[0];
        assert.ok(defaultModel, "stub should expose a model");
        const sr = new SessionRegistry({
            cwd: cwd as WorkspaceId,
            repo,
            sessionsRoot,
            env,
            models,
            defaultModel,
            getSystemPrompt: () => "test",
            tools: [],
            resources: {},
            streamOptions: {},
            spawnSubagent: async () => ({
                subSessionId: asSessionId("stub"),
                resultText: "",
                isError: true,
            }),
            spawnSkillSubagent: async () => ({ subSessionId: "", resultText: "", isError: true }),
            availableAgentTypes: [],
            skills: [],
            getToolContext: () => ({ env, workspace: cwd as WorkspaceId }),
        });
        const mr = new ModelRegistry({
            models,
            sessionRegistry: sr,
            providerKeyStore: store,
            builtinProviders: STUBS,
        });
        const sessionId = uuidv7();
        // Release the created handle before attaching: 0.85's repo rejects a
        // second open of the same id while the first is still live.
        await (await repo.create({ id: sessionId, cwd }, harnessContext)).close(harnessContext);
        sr.invalidateListCache();
        await sr.attach(asSessionId(sessionId));
        try {
            await assert.rejects(
                () => mr.setSessionModel(asSessionId(sessionId), "stub-a", "nonexistent-model"),
                /unknown model/,
            );
        } finally {
            await sr.dispose();
        }
    });

    it("configured=false when providerKeyStore has no entry for the provider", () => {
        const mr = new ModelRegistry({
            providerKeyStore: new ProviderKeyStore({}),
            models,
            sessionRegistry: makeSessionRegistry(),
            builtinProviders: STUBS,
        });
        // catalog still fully resident
        assert.equal(mr.listAvailableModels().length, 2);
        // ProviderKeyStore is the sole source of truth — process.env no longer influences configured.
        const stubA = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
        const stubB = mr.listConfiguredProviders().find((p) => p.id === "stub-b");
        assert.equal(stubA?.configured, false);
        assert.equal(stubB?.configured, false);
    });

    describe("custom providers — setCustomProviders reconcile", () => {
        it("registers customs at construction; listed with custom:true", () => {
            const customs = [
                {
                    id: "custom:a",
                    name: "Custom A",
                    api: "chatcomplete" as const,
                    baseUrl: "https://a.example.com/v1",
                    models: [{ id: "m1" }, { id: "m2" }],
                },
            ];
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                customProviders: customs,
            });
            // catalog includes builtin + custom
            const providers = models.getModels().map((m) => m.provider);
            assert.ok(providers.includes("custom:a"));
            assert.ok(providers.includes("stub-a"));

            const list = mr.listConfiguredProviders();
            const a = list.find((p) => p.id === "custom:a");
            assert.equal(a?.custom, true);
            assert.equal(a?.models.length, 2);
            assert.equal(a?.configured, false);
        });

        it("setCustomProviders upserts new and deletes removed (idempotent)", () => {
            const initial = [
                {
                    id: "custom:a",
                    name: "A",
                    api: "chatcomplete" as const,
                    baseUrl: "https://a.example.com/v1",
                    models: [{ id: "m1" }],
                },
                {
                    id: "custom:b",
                    name: "B",
                    api: "response" as const,
                    baseUrl: "https://b.example.com/v1",
                    models: [{ id: "m1" }],
                },
            ];
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                customProviders: initial,
            });
            assert.ok(models.getModels().some((m) => m.provider === "custom:a"));
            assert.ok(models.getModels().some((m) => m.provider === "custom:b"));

            // Replace: b deleted, a retained, c added
            mr.setCustomProviders([
                {
                    id: "custom:a",
                    name: "A renamed",
                    api: "anthropic" as const,
                    baseUrl: "https://a.example.com/v2", // changed baseUrl
                    models: [{ id: "m1" }, { id: "m2" }],
                },
                {
                    id: "custom:c",
                    name: "C",
                    api: "chatcomplete" as const,
                    baseUrl: "https://c.example.com/v1",
                    models: [{ id: "m1" }],
                },
            ]);

            const providers = models.getModels().map((m) => m.provider);
            assert.ok(providers.includes("custom:a"), "a 仍在");
            assert.ok(providers.includes("custom:c"), "c 新增");
            assert.ok(!providers.includes("custom:b"), "b 已删");

            // a's catalog reflects the new baseUrl (changed provider field → Model.baseUrl)
            const aModels = mr.listAvailableModels("custom:a");
            assert.equal(aModels.length, 2);
            // b is gone entirely
            assert.equal(mr.listAvailableModels("custom:b").length, 0);
        });

        it("setCustomProviders replaces same id's models (upsert by id)", () => {
            // Real scenario: user edits a custom provider's models list, server saves, and
            // settings.write pushes the new full list — old model ids must be replaced by the new
            // list, not accumulated.
            const initial = [
                {
                    id: "custom:a",
                    name: "A",
                    api: "chatcomplete" as const,
                    baseUrl: "https://a.example.com/v1",
                    models: [{ id: "old-1" }, { id: "old-2" }, { id: "old-3" }],
                },
            ];
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                customProviders: initial,
            });
            assert.deepEqual(
                mr.listAvailableModels("custom:a").map((m) => m.id),
                ["old-1", "old-2", "old-3"],
            );

            // After editing: only one new model remains
            mr.setCustomProviders([
                {
                    id: "custom:a",
                    name: "A",
                    api: "chatcomplete" as const,
                    baseUrl: "https://a.example.com/v1",
                    models: [{ id: "new-1" }],
                },
            ]);

            assert.deepEqual(
                mr.listAvailableModels("custom:a").map((m) => m.id),
                ["new-1"],
                "old models must be replaced by the new list, not accumulated",
            );
        });

        it("setCustomProviders leaves builtin providers untouched", () => {
            const store = new ProviderKeyStore({ "stub-a": "k-1234567890" });
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
            });
            const beforeBuiltins = models
                .getModels()
                .filter((m) => !m.provider.startsWith("custom:"))
                .map((m) => m.provider)
                .sort();
            mr.setCustomProviders([
                {
                    id: "custom:z",
                    name: "Z",
                    api: "chatcomplete" as const,
                    baseUrl: "https://z.example.com/v1",
                    models: [{ id: "m1" }],
                },
            ]);
            const afterBuiltins = models
                .getModels()
                .filter((m) => !m.provider.startsWith("custom:"))
                .map((m) => m.provider)
                .sort();
            assert.deepEqual(afterBuiltins, beforeBuiltins, "builtins untouched");
            assert.ok(models.getModels().some((m) => m.provider === "custom:z"));
        });
    });

    describe("providerExtraModels — user-added models on built-ins", () => {
        it("constructor merges extras on top of the static list", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            assert.deepEqual(
                mr.listAvailableModels("stub-a").map((m) => m.id),
                ["model-a", "extra-1"],
            );
            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            assert.deepEqual(
                view?.models.map((m) => [m.id, m.origin]),
                [
                    ["model-a", "builtin"],
                    ["extra-1", "extra"],
                ],
            );
            // stub-b has no extras — everything stays "builtin".
            const viewB = mr.listConfiguredProviders().find((p) => p.id === "stub-b");
            assert.ok(viewB?.models.every((m) => m.origin === "builtin"));
        });

        it("the view carries baseUrl/api for built-ins so the UI can show them read-only", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
            });
            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            assert.equal(view?.baseUrl, "https://stub.example.com");
            // The stub's static model is openai-responses → maps back to "response".
            assert.equal(view?.api, "response");
        });

        it("extra models inherit the provider's api/baseUrl from its static template", () => {
            const store = new ProviderKeyStore({});
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            const extra = models.getModel("stub-a", "extra-1");
            assert.equal(extra?.api, "openai-responses", "same api as stub-a's static model");
            assert.equal(extra?.baseUrl, "https://stub.example.com");
            assert.equal(extra?.provider, "stub-a");
        });

        it("an added model inherits the provider's thinking capability and output cap", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const thinking = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [{ ...template, reasoning: true, maxTokens: 65_536 }],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => thinking }],
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            const extra = models.getModel("stub-a", "extra-1");
            // A thinking model left marked as non-reasoning keeps reasoning by
            // default and spends the output budget on it.
            assert.equal(extra?.reasoning, true);
            assert.equal(extra?.maxTokens, 65_536);
        });

        it("an added model inherits from the first reasoning model, not a legacy first entry", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            // OpenAI's catalog starts with gpt-4: no reasoning, an 8k output cap.
            const catalog = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [
                    { ...template, id: "legacy", reasoning: false, maxTokens: 8_192 },
                    {
                        ...template,
                        id: "other-api",
                        api: "openai-completions" as Api,
                        reasoning: true,
                        maxTokens: 1_000_000,
                    },
                    {
                        ...template,
                        id: "current",
                        reasoning: true,
                        maxTokens: 128_000,
                        thinkingLevelMap: { minimal: "minimal" },
                    },
                    { ...template, id: "later", reasoning: true, maxTokens: 512_000 },
                ],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => catalog }],
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            const extra = models.getModel("stub-a", "extra-1");
            assert.equal(extra?.api, "openai-responses", "the first model's api, never another");
            assert.equal(extra?.reasoning, true);
            assert.equal(
                extra?.maxTokens,
                128_000,
                "the first reasoning model, not the largest cap",
            );
            assert.equal(extra?.thinkingLevelMap?.minimal, "minimal");
        });

        it("an added model falls back to the first model when none reasons", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const catalog = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [
                    { ...template, id: "a", maxTokens: 4_096 },
                    { ...template, id: "b", maxTokens: 16_384 },
                ],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => catalog }],
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            const extra = models.getModel("stub-a", "extra-1");
            assert.equal(extra?.reasoning, false);
            assert.equal(extra?.maxTokens, 4_096);
        });

        it("an added anthropic-messages model declares off unsupported, so pi never disables thinking", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const thinking = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [
                    { ...template, api: "anthropic-messages" as Api, reasoning: true },
                ],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => thinking }],
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            const extra = models.getModel("stub-a", "extra-1");
            // pi's own rule (anthropic-messages adapter): a call that omits a
            // reasoning level sends `thinking: {type:"disabled"}` unless the
            // level map says the model has no "off". A provider that rejects
            // that flag answers HTTP 400, and the request comes back empty.
            assert.equal(extra?.thinkingLevelMap?.off, null);
            const sendsDisabled =
                extra?.reasoning === true && extra?.thinkingLevelMap?.off !== null;
            assert.equal(sendsDisabled, false, "pi must not disable thinking for this model");
        });

        it("the template's own thinking level map wins over the default off", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const thinking = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [
                    {
                        ...template,
                        api: "anthropic-messages" as Api,
                        reasoning: true,
                        thinkingLevelMap: { off: "none", xhigh: "xhigh" },
                    },
                ],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => thinking }],
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            const extra = models.getModel("stub-a", "extra-1");
            assert.equal(extra?.thinkingLevelMap?.off, "none", "the template's own off wins");
            assert.equal(extra?.thinkingLevelMap?.xhigh, "xhigh", "the provider's levels survive");
        });

        it("an added model on another api keeps the template's map, so thinking can still be turned off", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            for (const api of ["openai-completions", "openai-responses", "google-generative-ai"]) {
                const thinking = {
                    ...stubProvider("stub-a", "model-a"),
                    getModels: () => [
                        {
                            ...template,
                            api: api as Api,
                            reasoning: true,
                            thinkingLevelMap: { xhigh: "xhigh" },
                        },
                    ],
                };
                new ModelRegistry({
                    models,
                    sessionRegistry: makeSessionRegistry(),
                    providerKeyStore: store,
                    builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => thinking }],
                    providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
                });
                const extra = models.getModel("stub-a", "extra-1");
                // On these apis pi skips the disable parameter when off is null
                // (deepseek thinking:disabled, openrouter/responses effort:none),
                // so a default null here would leave "off" thinking anyway.
                assert.notEqual(
                    extra?.thinkingLevelMap?.off,
                    null,
                    `${api} must not force off:null`,
                );
                assert.equal(extra?.thinkingLevelMap?.xhigh, "xhigh");
            }
        });

        it("an added model on another api with no template map carries none", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const thinking = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [{ ...template, reasoning: true }],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => thinking }],
                providerExtraModels: { "stub-a": [{ id: "extra-1" }] },
            });
            assert.equal(models.getModel("stub-a", "extra-1")?.thinkingLevelMap, undefined);
        });

        it("the user can declare a model as non-reasoning over its provider's default", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const thinking = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [{ ...template, reasoning: true }],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => thinking }],
                providerExtraModels: { "stub-a": [{ id: "extra-1", reasoning: false }] },
            });
            assert.equal(models.getModel("stub-a", "extra-1")?.reasoning, false);
        });

        it("an added model carries the context window the user declared", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerExtraModels: {
                    "stub-a": [{ id: "extra-1", contextWindow: 999_999 }, { id: "extra-2" }],
                },
            });
            assert.equal(models.getModel("stub-a", "extra-1")?.contextWindow, 999_999);
            // The provider view is what the settings UI renders and edits.
            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            assert.equal(view?.models.find((m) => m.id === "extra-1")?.contextWindow, 999_999);
            // An undeclared window stays undeclared — the server default applies
            // and the settings UI must not write that default into the config.
            assert.equal(view?.models.find((m) => m.id === "extra-2")?.contextWindow, undefined);
            assert.equal(models.getModel("stub-a", "extra-2")?.contextWindow, 256_000);
        });

        it("caps inherited template maxTokens to contextWindow unless explicitly declared", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            const hugeTemplate = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [{ ...template, id: "m3", reasoning: true, maxTokens: 524_288 }],
            };
            const withinWindowTemplate = {
                ...stubProvider("stub-b", "model-b"),
                getModels: () => [{ ...template, id: "m4", reasoning: true, maxTokens: 100_000 }],
            };
            new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [
                    { id: "stub-a", name: "Stub A", factory: () => hugeTemplate },
                    { id: "stub-b", name: "Stub B", factory: () => withinWindowTemplate },
                ],
                providerExtraModels: {
                    "stub-a": [
                        { id: "default-window" },
                        { id: "small-window", contextWindow: 128_000 },
                        { id: "explicit-max", contextWindow: 128_000, maxTokens: 160_000 },
                    ],
                    "stub-b": [{ id: "within-window", contextWindow: 128_000 }],
                },
            });
            assert.equal(models.getModel("stub-a", "default-window")?.contextWindow, 256_000);
            assert.equal(models.getModel("stub-a", "default-window")?.maxTokens, 256_000);
            assert.equal(models.getModel("stub-a", "small-window")?.contextWindow, 128_000);
            assert.equal(models.getModel("stub-a", "small-window")?.maxTokens, 128_000);
            assert.equal(models.getModel("stub-b", "within-window")?.maxTokens, 100_000);
            assert.equal(models.getModel("stub-a", "explicit-max")?.maxTokens, 160_000);
        });

        it("an added model sees images only when the user declares it, not from its template", () => {
            const store = new ProviderKeyStore({});
            const template = stubProvider("stub-a", "model-a").getModels()[0];
            assert.ok(template);
            // The template sees images; that must not leak onto a hand-added id.
            const vision = {
                ...stubProvider("stub-a", "model-a"),
                getModels: () => [
                    { ...template, input: ["text", "image"] as ("text" | "image")[] },
                ],
            };
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: [{ id: "stub-a", name: "Stub A", factory: () => vision }],
                providerExtraModels: {
                    "stub-a": [{ id: "plain" }, { id: "eyes", input: ["text", "image"] }],
                },
            });
            assert.deepEqual(models.getModel("stub-a", "plain")?.input, ["text"]);
            assert.deepEqual(models.getModel("stub-a", "eyes")?.input, ["text", "image"]);

            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            // Declared only: an undeclared extra must not round-trip a default into config.
            assert.equal(view?.models.find((m) => m.id === "plain")?.input, undefined);
            assert.deepEqual(view?.models.find((m) => m.id === "eyes")?.input, ["text", "image"]);
            // A catalog model reports pi's own input kinds.
            assert.deepEqual(view?.models.find((m) => m.id === "model-a")?.input, [
                "text",
                "image",
            ]);
        });

        it("keeps the static model canonical when an extra reuses its id", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerExtraModels: { "stub-a": [{ id: "model-a", name: "manual alias" }] },
            });
            assert.deepEqual(
                mr.listAvailableModels("stub-a").map((m) => m.id),
                ["model-a"],
            );
            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            assert.deepEqual(
                view?.models.map((m) => [m.id, m.origin]),
                [["model-a", "builtin"]],
            );
        });

        it("setProviderModelEdits re-registers built-ins with the new extras", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
            });
            mr.setProviderModelEdits({ "stub-b": [{ id: "extra-b" }] }, {});
            assert.deepEqual(
                mr.listAvailableModels("stub-b").map((m) => m.id),
                ["model-b", "extra-b"],
            );
            // Replacing again drops the previous extras (whole-object replace).
            mr.setProviderModelEdits({}, {});
            assert.deepEqual(
                mr.listAvailableModels("stub-b").map((m) => m.id),
                ["model-b"],
            );
        });
    });

    describe("providerHiddenModels — removed static models on built-ins", () => {
        it("constructor filters hidden ids out of the catalog", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerHiddenModels: { "stub-a": ["model-a"] },
            });
            assert.deepEqual(
                mr.listAvailableModels("stub-a").map((m) => m.id),
                [],
            );
            // Other providers are untouched.
            assert.deepEqual(
                mr.listAvailableModels("stub-b").map((m) => m.id),
                ["model-b"],
            );
        });

        it("keeps hidden ids in the view tagged 'hidden' so the UI can restore them", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerHiddenModels: { "stub-a": ["model-a"] },
            });
            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            assert.deepEqual(
                view?.models.map((m) => [m.id, m.origin]),
                [["model-a", "hidden"]],
            );
        });

        it("hiding a static id does not drop a user-added entry of the same name", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
                providerExtraModels: { "stub-a": [{ id: "model-a" }] },
                providerHiddenModels: { "stub-a": ["model-a"] },
            });
            // The extra survives the hide — extras and removals are independent.
            assert.deepEqual(
                mr.listAvailableModels("stub-a").map((m) => m.id),
                ["model-a"],
            );
            const view = mr.listConfiguredProviders().find((p) => p.id === "stub-a");
            assert.deepEqual(
                view?.models.map((m) => [m.id, m.origin]),
                [
                    ["model-a", "extra"],
                    ["model-a", "hidden"],
                ],
            );
        });

        it("setProviderModelEdits applies and clears hides", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
                builtinProviders: STUBS,
            });
            mr.setProviderModelEdits({}, { "stub-a": ["model-a"] });
            assert.deepEqual(
                mr.listAvailableModels("stub-a").map((m) => m.id),
                [],
            );
            // Restoring passes an empty hidden map for that provider.
            mr.setProviderModelEdits({}, {});
            assert.deepEqual(
                mr.listAvailableModels("stub-a").map((m) => m.id),
                ["model-a"],
            );
        });

        it("exposes classifierModels separately from chat models for built-in classifier providers", () => {
            const store = new ProviderKeyStore({});
            const mr = new ModelRegistry({
                models,
                sessionRegistry: makeSessionRegistry(),
                providerKeyStore: store,
            });
            const listed = mr.listConfiguredProviders();
            for (const id of [
                "typesafe",
                "openai",
                "openrouter",
                "cloudflare-workers-ai",
                "baseten",
                "vercel-ai-gateway",
            ]) {
                const view = listed.find((p) => p.id === id);
                assert.ok(view, `expected built-in provider ${id}`);
                assert.ok(
                    (view.classifierModels?.length ?? 0) > 0,
                    `expected classifierModels on ${id}`,
                );
                const chatIds = new Set(view.models.map((m) => m.id));
                if (id !== "openai") {
                    for (const cls of view.classifierModels ?? []) {
                        assert.equal(
                            chatIds.has(cls.id),
                            false,
                            `classifier ${cls.id} must not appear in chat models`,
                        );
                    }
                }
            }
            const openai = listed.find((p) => p.id === "openai");
            assert.ok(openai?.classifierModels?.some((m) => m.id === "gpt-6-luna"));
            const typesafe = listed.find((p) => p.id === "typesafe");
            assert.equal(typesafe?.models.length, 0);
            assert.equal(typesafe?.classifierModels?.[0]?.id, "jev-latest");
        });

        it("caps default maxTokens to contextWindow for small custom provider models", () => {
            const custom = buildCustomProvider({
                id: "custom:local",
                name: "Local",
                api: "chatcomplete",
                baseUrl: "http://localhost:1234/v1",
                models: [
                    { id: "small", contextWindow: 4096 },
                    { id: "explicit", contextWindow: 4096, maxTokens: 2048 },
                ],
            });
            const small = custom.getModels().find((m) => m.id === "small");
            const explicit = custom.getModels().find((m) => m.id === "explicit");
            assert.equal(small?.contextWindow, 4096);
            assert.equal(small?.maxTokens, 4096);
            assert.equal(explicit?.maxTokens, 2048);
        });
    });
});
