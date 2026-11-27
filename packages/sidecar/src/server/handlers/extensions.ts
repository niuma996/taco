/**
 * extensions.* handler — extension registry status queries.
 */

import { isDeepStrictEqual } from "node:util";
import type { ExtensionsStatusResult, TacoGlobalConfigShape } from "@taco-ai/protocol";
import { readGlobalConfig } from "../../config/config.ts";
import { isExtensionNameList } from "../../extensions/configuration.ts";
import type { ExtensionRegistry, RegistryReport } from "../../extensions/registry.ts";
import { registerMethod } from "../methodRegistry.ts";
import { registerExtensionConfigHandlers } from "./extensionConfig.ts";

export function registerExtensionsHandlers(): void {
    registerExtensionConfigHandlers();
    registerMethod("extensionsStatus", false, async ({ server, params }) => {
        const registry = server.extensionRegistry;
        if (!registry) {
            const empty: ExtensionsStatusResult = {
                loaded: [],
                failed: [],
                unauthorized: [],
                disabled: [],
                disabledEntries: [],
                pendingRestart: {
                    loadedButDisabled: [],
                    disabledButEnabled: [],
                    failed: [],
                    configuration: [],
                },
            };
            return empty;
        }
        const scope = params?.workspace
            ? server.workspaceExtensions?.(params.workspace)
            : undefined;
        const workspace =
            scope && params?.workspace
                ? { cwd: params.workspace, entries: await scope.activationReport() }
                : undefined;
        const r = registry.report;
        const runScopedToggles = registry.runScopedToggleNames();
        return {
            ...(runScopedToggles.length > 0 ? { runScopedToggles } : {}),
            ...(workspace ? { workspace } : {}),
            loaded: r.loaded.map((e) => ({
                name: e.name,
                version: e.version,
                source: e.source,
                permissions: e.permissions,
                description: e.description,
                whenToUse: e.whenToUse,
                tags: e.tags,
                configSchema: e.configSchema,
                contributions: e.contributions,
            })),
            failed: r.failed.map((entry) => ({
                ...entry,
                configSchema: registry.configSchema(entry.name),
            })),
            unauthorized: r.unauthorized,
            disabled: r.disabled,
            disabledEntries: r.disabledEntries,
            pendingRestart: pendingRestart(registry, r, new Set(runScopedToggles)),
        } satisfies ExtensionsStatusResult;
    });
}

function pendingRestart(
    registry: ExtensionRegistry,
    report: RegistryReport,
    runScoped: ReadonlySet<string>,
): ExtensionsStatusResult["pendingRestart"] {
    let current: TacoGlobalConfigShape;
    try {
        current = readGlobalConfig();
    } catch {
        // Runtime diagnostics remain useful even when taco.json cannot be parsed.
        return { loadedButDisabled: [], disabledButEnabled: [], failed: [], configuration: [] };
    }
    const actual = registry.configurationSnapshot();
    const configuredDisabled =
        current.disabledExtensions === undefined ? [] : current.disabledExtensions;
    const currentDisabled = new Set(
        isExtensionNameList(configuredDisabled) ? configuredDisabled : actual.disabled,
    );
    const configuredExtensions = current.extensions === undefined ? [] : current.extensions;
    const currentExtensions = new Set(
        isExtensionNameList(configuredExtensions) ? configuredExtensions : actual.extensions,
    );
    const currentConfig = current.extensionConfig ?? {};
    const loadedButDisabled = report.loaded
        .filter((entry) => !runScoped.has(entry.name) && currentDisabled.has(entry.name))
        .map((entry) => entry.name);
    const disabledButEnabled = report.disabled.filter(
        (name) => !runScoped.has(name) && !currentDisabled.has(name),
    );
    const pendingToggle = new Set([...loadedButDisabled, ...disabledButEnabled]);
    const names = new Set<string>([
        ...actual.disabled,
        ...currentDisabled,
        ...actual.extensions,
        ...currentExtensions,
        ...Object.keys(actual.values),
        ...Object.keys(currentConfig),
    ]);
    const valueFor = (values: Record<string, unknown>, name: string): unknown =>
        Object.hasOwn(values, name) ? (values[name] ?? {}) : {};
    const configuration = [...names].filter(
        (name) =>
            (!runScoped.has(name) &&
                !pendingToggle.has(name) &&
                actual.disabled.has(name) !== currentDisabled.has(name)) ||
            actual.extensions.has(name) !== currentExtensions.has(name) ||
            !isDeepStrictEqual(valueFor(actual.values, name), valueFor(currentConfig, name)),
    );
    const changed = new Set(configuration);
    const failed = [
        ...new Set(
            report.failed
                .filter((entry) => !currentDisabled.has(entry.name) && changed.has(entry.name))
                .map((entry) => entry.name),
        ),
    ];
    return { loadedButDisabled, disabledButEnabled, failed, configuration };
}
