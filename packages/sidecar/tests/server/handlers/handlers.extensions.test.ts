import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import type { ExtensionsStatusResult } from "@taco-ai/protocol";
import { saveGlobalConfig } from "../../../src/config/config.ts";
import { activateExtensions } from "../../../src/extensions/activation.ts";
import { outputRedactionManifest } from "../../../src/extensions/builtinManifests.ts";
import { loadExtensions } from "../../../src/extensions/loader.ts";
import { ExtensionRegistry } from "../../../src/extensions/registry.ts";
import { ProviderKeyStore } from "../../../src/runtime/models/providerKeyStore.ts";
import { registerExtensionsHandlers } from "../../../src/server/handlers/extensions.ts";
import { registerSettingsHandlers, toView } from "../../../src/server/handlers/settings.ts";
import { SidecarServer } from "../../../src/server/server.ts";
import { callMethod } from "../../_helpers/handlerCall.ts";
import { useTempTacoHome } from "../../_helpers/tempTacoHome.ts";

function assertPendingReasonsCover(result: ExtensionsStatusResult): void {
    const pending = result.pendingRestart;
    const listed = new Set([
        ...pending.loadedButDisabled,
        ...pending.disabledButEnabled,
        ...pending.failed,
        ...pending.configuration,
    ]);
    const explained = new Set((pending.details ?? []).map((detail) => detail.name));
    assert.deepEqual(explained, listed);
    for (const detail of pending.details ?? []) {
        assert.ok(detail.reasons.length > 0, detail.name);
    }
}

describe("extensions.status", () => {
    const home = useTempTacoHome();
    before(() => {
        registerExtensionsHandlers();
        registerSettingsHandlers();
    });
    beforeEach(() => writeFileSync(join(home, "taco.json"), "{}"));

    it("separates actual loaded state from pending disable and configuration changes", async () => {
        void home;
        const registry = new ExtensionRegistry();
        registry.captureConfiguration(new Set(), { alpha: { value: 1 } });
        registry.addTool("alpha", { name: "alphaTool" } as never);
        registry.recordLoaded({
            name: "alpha",
            version: "1.0.0",
            source: "external",
            permissions: ["tools"],
            configSchema: { type: "object" },
        });
        saveGlobalConfig({
            disabledExtensions: ["alpha"],
            extensionConfig: { alpha: { value: 2 }, secret: "not-returned" },
        });

        const result = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: registry },
            params: {},
        });
        assert.deepEqual(
            result.loaded.map((entry) => entry.name),
            ["alpha"],
        );
        assert.deepEqual(result.disabled, []);
        assert.deepEqual(result.pendingRestart.loadedButDisabled, ["alpha"]);
        assert.deepEqual(result.pendingRestart.configuration.sort(), ["alpha", "secret"]);
        assert.deepEqual(result.pendingRestart.details, [
            { name: "alpha", reasons: ["disable", "configuration"] },
            { name: "secret", reasons: ["configuration"] },
        ]);
        assert.deepEqual(result.loaded[0]?.contributions.tools, ["alphaTool"]);
        assert.deepEqual(result.loaded[0]?.configSchema, { type: "object" });
        assertPendingReasonsCover(result);
        assert.equal(JSON.stringify(result).includes("not-returned"), false);
        assert.equal(
            Object.hasOwn(
                toView({ extensionConfig: { alpha: { secret: "hidden" } } }),
                "extensionConfig",
            ),
            false,
        );
    });

    it("reports pending enable and load failure without changing actual state", async () => {
        const disabledRegistry = new ExtensionRegistry();
        disabledRegistry.captureConfiguration(new Set(["disabled-ext"]), {});
        disabledRegistry.recordDisabled("disabled-ext", {
            version: "1.0.0",
            source: "external",
            configSchema: { type: "object" },
        });
        saveGlobalConfig({ disabledExtensions: [], extensionConfig: {} });
        const disabled = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: disabledRegistry },
            params: {},
        });
        assert.deepEqual(disabled.disabled, ["disabled-ext"]);
        assert.equal(disabled.disabledEntries[0]?.version, "1.0.0");
        assert.deepEqual(disabled.pendingRestart.disabledButEnabled, ["disabled-ext"]);

        const failedRegistry = new ExtensionRegistry();
        failedRegistry.captureConfiguration(new Set(), {});
        failedRegistry.recordFailed("failed-ext", "bad config");
        const failed = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: failedRegistry },
            params: {},
        });
        assert.deepEqual(failed.pendingRestart.failed, []);
        saveGlobalConfig({ extensionConfig: { "failed-ext": { fixed: true } } });
        const changed = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: failedRegistry },
            params: {},
        });
        assert.deepEqual(changed.pendingRestart.failed, ["failed-ext"]);
        assert.deepEqual(changed.pendingRestart.details, [
            { name: "failed-ext", reasons: ["loadFailure", "configuration"] },
        ]);
        assertPendingReasonsCover(changed);
    });
    it("reports npm allowlist additions and removals requiring restart", async () => {
        const registry = new ExtensionRegistry();
        const start = ["old-package"];
        registry.captureConfiguration(new Set(), {}, start);
        saveGlobalConfig({ extensions: ["new-package"] });
        const result = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: registry },
            params: {},
        });
        assert.deepEqual(result.pendingRestart.configuration.sort(), [
            "new-package",
            "old-package",
        ]);
        assert.deepEqual(result.pendingRestart.details, [
            { name: "old-package", reasons: ["npmRemoved"] },
            { name: "new-package", reasons: ["npmAdded"] },
        ]);
        assertPendingReasonsCover(result);
        saveGlobalConfig({ extensions: start });
        const restored = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: registry },
            params: {},
        });
        assert.deepEqual(restored.pendingRestart.configuration, []);
        assertPendingReasonsCover(restored);
    });

    it("explains a failed plugin saved as disabled, and an npm removal as a removal", async () => {
        const disabled = new ExtensionRegistry();
        disabled.captureConfiguration(new Set(), {});
        disabled.recordFailed("ghost", "syntax error");
        saveGlobalConfig({ disabledExtensions: ["ghost"] });
        const savedOff = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: disabled },
            params: {},
        });
        assert.deepEqual(savedOff.pendingRestart.configuration, ["ghost"]);
        assert.deepEqual(savedOff.pendingRestart.failed, []);
        assert.deepEqual(savedOff.pendingRestart.details, [
            { name: "ghost", reasons: ["disable"] },
        ]);
        assertPendingReasonsCover(savedOff);

        const removed = new ExtensionRegistry();
        removed.captureConfiguration(new Set(), {}, ["ghost"]);
        removed.recordFailed("ghost", "syntax error");
        saveGlobalConfig({ extensions: [], disabledExtensions: [] });
        const dropped = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: removed },
            params: {},
        });
        assert.deepEqual(dropped.pendingRestart.failed, ["ghost"]);
        assert.deepEqual(dropped.pendingRestart.details, [
            { name: "ghost", reasons: ["npmRemoved"] },
        ]);
        assertPendingReasonsCover(dropped);
    });

    it("applies run-scoped toggles through settings.write without discarding other pending changes", async () => {
        const redaction = outputRedactionManifest.name;
        const office = "@taco/builtin-officecli";
        // A reserved builtin name can also appear in the persisted npm list.
        const extensions = [redaction];
        saveGlobalConfig({ extensions, disabledExtensions: [redaction] });
        const registry = await loadExtensions({ extensions, disabledExtensions: [redaction] });
        const server = new SidecarServer({
            extensionRegistry: registry,
            providerKeyStore: new ProviderKeyStore({}),
        });
        const read = () => callMethod<ExtensionsStatusResult>("extensions.status", { server });
        const write = (disabledExtensions: string[]) =>
            callMethod("settings.write", {
                server,
                params: { global: { disabledExtensions } },
            });
        try {
            assert.deepEqual(
                (await read()).disabled.filter((name) => name === redaction),
                [redaction],
            );
            await write([office]);
            const enabled = await read();
            assert.deepEqual(enabled.runScopedToggles, [redaction]);
            assert.ok(!enabled.disabled.includes(redaction));
            assert.equal(
                enabled.loaded.find((entry) => entry.name === redaction)?.contributions
                    .toolResultHooks,
                1,
            );
            assert.deepEqual(enabled.pendingRestart.loadedButDisabled, [office]);
            assert.deepEqual(enabled.pendingRestart.disabledButEnabled, []);
            assert.deepEqual(enabled.pendingRestart.configuration, []);

            await write([redaction, office]);
            const disabled = await read();
            assert.ok(disabled.disabled.includes(redaction));
            assert.ok(!disabled.loaded.some((entry) => entry.name === redaction));
            assert.deepEqual(disabled.pendingRestart.loadedButDisabled, [office]);
        } finally {
            await server.stop();
        }
    });

    it("does not require restart for a hand-edited run-scoped switch, and retains its last setting if the list is malformed", async () => {
        const redaction = outputRedactionManifest.name;
        const registry = await loadExtensions({ extensions: [] });
        const server = new SidecarServer({
            extensionRegistry: registry,
            providerKeyStore: new ProviderKeyStore({}),
        });
        const read = () => callMethod<ExtensionsStatusResult>("extensions.status", { server });
        try {
            saveGlobalConfig({ disabledExtensions: [redaction] });
            const beforeRefresh = await read();
            assert.ok(beforeRefresh.loaded.some((entry) => entry.name === redaction));
            assert.deepEqual(beforeRefresh.pendingRestart.loadedButDisabled, []);
            assert.deepEqual(beforeRefresh.pendingRestart.configuration, []);
            await server.refreshConfiguration();
            assert.ok((await read()).disabled.includes(redaction));

            writeFileSync(join(home, "taco.json"), JSON.stringify({ disabledExtensions: {} }));
            await server.refreshConfiguration();
            assert.ok((await read()).disabled.includes(redaction));
        } finally {
            await server.stop();
        }
    });

    it("keeps runtime diagnostics available when config JSON is invalid", async () => {
        const registry = new ExtensionRegistry();
        registry.recordFailed("broken", "import failed");
        writeFileSync(join(home, "taco.json"), "{ invalid JSON");
        const result = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server: { extensionRegistry: registry },
            params: {},
        });
        assert.equal(result.failed[0]?.reason, "import failed");
        assert.ok(Object.values(result.pendingRestart).every((names) => names.length === 0));
        writeFileSync(join(home, "taco.json"), "{}");
    });
    it("returns activation state only for the requested existing workspace", async () => {
        const registry = new ExtensionRegistry();
        registry.recordLoaded({ name: "test", version: "1", source: "external", permissions: [] });
        registry.addWorkspaceActivator("external", "test", () => ({
            commandPermissionRules: ["example *"],
        }));
        const extensions = await activateExtensions(registry, { cwd: home });
        const server = {
            extensionRegistry: registry,
            workspaceExtensions: (cwd: string) => (cwd === home ? extensions : undefined),
        };
        const result = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server,
            params: { workspace: home },
        });
        assert.equal(result.workspace?.entries[0]?.state, "active");
        assert.deepEqual(result.workspace?.entries[0]?.contributions.commandPermissionRules, [
            "example *",
        ]);
        const absent = await callMethod<ExtensionsStatusResult>("extensions.status", {
            server,
            params: { workspace: home + "/absent" },
        });
        assert.equal(absent.workspace, undefined);
        const global = await callMethod<ExtensionsStatusResult>("extensions.status", { server });
        assert.equal(global.workspace, undefined);
    });
});
