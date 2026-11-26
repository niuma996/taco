import assert from "node:assert/strict";
import { test } from "node:test";
import { type ResolvedTacoConfig, resolveConfig } from "../../src/config/config.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { RuntimeConfiguration } from "../../src/server/runtimeConfiguration.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

useTempTacoHome("runtime-configuration");

const provider = {
    id: "custom:runtime-config",
    name: "Runtime config",
    api: "chatcomplete" as const,
    baseUrl: "https://example.invalid/v1",
    models: [{ id: "next-model" }],
};

test("refresh reconciles catalogs before defaults and announces each effective change once", () => {
    let current: ResolvedTacoConfig = resolveConfig();
    let fail = false;
    const calls: string[] = [];
    const configuration = new RuntimeConfiguration(
        {
            providerKeyStore: new ProviderKeyStore({}),
            resolveConfig: () => {
                if (fail) throw new Error("invalid config");
                return current;
            },
        },
        {
            runtimes: () => [runtime],
            onModelsChanged: () => calls.push("announce"),
        },
    );
    const runtime = {
        setCustomProviders: () => {
            assert.equal(configuration.getProviderEndpoint(provider.id)?.baseUrl, provider.baseUrl);
            calls.push("catalog");
        },
        setProviderModelEdits: () => calls.push("edits"),
        setDefaultModel: (model?: string, id?: string) => {
            assert.equal(model, "next-model");
            assert.equal(id, provider.id);
            calls.push("default");
        },
        updateInstructionsConfig: () => calls.push("instructions"),
        invalidateCompactionCache: () => calls.push("compaction"),
    };
    current = {
        ...current,
        customProviders: [provider],
        providerHiddenModels: { anthropic: ["hidden"] },
        defaultModel: "next-model",
        defaultProvider: provider.id,
        instructions: { enabled: false },
        compaction: { enabled: false, threshold: 0.5 },
    };
    configuration.refresh();
    configuration.refresh();
    fail = true;
    configuration.refresh();
    assert.deepEqual(calls, [
        "catalog",
        "edits",
        "default",
        "instructions",
        "compaction",
        "announce",
    ]);
    assert.equal(configuration.workspaceDefaults.defaultModel, "next-model");
    assert.equal(configuration.workspaceDefaults.instructionsConfig?.enabled, false);
});
