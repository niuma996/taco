/**
 * extensions.* handler — extension registry status queries.
 */

import { isDeepStrictEqual } from "node:util";
import type {
    ExtensionPendingRestartDetail,
    ExtensionPendingRestartReason,
    ExtensionsStatusResult,
    TacoGlobalConfigShape,
} from "@taco-ai/protocol";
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
                ? {
                      cwd: params.workspace,
                      entries: await scope.activationReport(),
                      sessionFailures: scope.sessionFailures(),
                  }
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
        return {
            loadedButDisabled: [],
            disabledButEnabled: [],
            failed: [],
            configuration: [],
            details: [],
        };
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
    return {
        loadedButDisabled,
        disabledButEnabled,
        failed,
        configuration,
        details: pendingDetails({
            loadedButDisabled,
            disabledButEnabled,
            failed,
            configuration,
            runScoped,
            actualExtensions: actual.extensions,
            currentExtensions,
            actualDisabled: actual.disabled,
            currentDisabled,
            actualValues: actual.values,
            currentValues: currentConfig,
        }),
    };
}

/**
 * Why each plugin's saved changes wait for a restart.
 *
 * The arrays above say what changed; this says which kind of change it was.
 * Every name in those arrays gets at least one reason, so the count and the
 * dialog list the same plugins.
 */
function pendingDetails(input: {
    loadedButDisabled: readonly string[];
    disabledButEnabled: readonly string[];
    failed: readonly string[];
    configuration: readonly string[];
    runScoped: ReadonlySet<string>;
    actualExtensions: ReadonlySet<string>;
    currentExtensions: ReadonlySet<string>;
    actualDisabled: ReadonlySet<string>;
    currentDisabled: ReadonlySet<string>;
    actualValues: Record<string, unknown>;
    currentValues: Record<string, unknown>;
}): ExtensionPendingRestartDetail[] {
    const details = new Map<string, Set<ExtensionPendingRestartReason>>();
    const add = (name: string, reason: ExtensionPendingRestartReason): void => {
        const reasons = details.get(name) ?? new Set<ExtensionPendingRestartReason>();
        reasons.add(reason);
        details.set(name, reasons);
    };
    const valueChanged = (name: string): boolean => {
        const before = Object.hasOwn(input.actualValues, name)
            ? (input.actualValues[name] ?? {})
            : {};
        const after = Object.hasOwn(input.currentValues, name)
            ? (input.currentValues[name] ?? {})
            : {};
        return !isDeepStrictEqual(before, after);
    };
    for (const name of input.loadedButDisabled) add(name, "disable");
    for (const name of input.disabledButEnabled) add(name, "enable");
    for (const name of input.failed) {
        // A removed npm entry is explained as npmRemoved. loadFailure is only
        // the saved configuration a restart will retry.
        if (valueChanged(name)) add(name, "loadFailure");
    }
    for (const name of input.configuration) {
        if (input.currentExtensions.has(name) && !input.actualExtensions.has(name)) {
            add(name, "npmAdded");
        } else if (input.actualExtensions.has(name) && !input.currentExtensions.has(name)) {
            add(name, "npmRemoved");
        }
        if (
            !input.runScoped.has(name) &&
            input.currentDisabled.has(name) !== input.actualDisabled.has(name)
        ) {
            add(name, input.currentDisabled.has(name) ? "disable" : "enable");
        }
        if (valueChanged(name)) add(name, "configuration");
        if (!details.has(name)) add(name, "configuration");
    }
    return [...details].map(([name, reasons]) => ({ name, reasons: [...reasons] }));
}
