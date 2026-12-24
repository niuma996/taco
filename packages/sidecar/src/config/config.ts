/**
 * Taco config loading — TACO_HOME root (default ~/.taco).
 *
 * Loading order (later overrides earlier):
 *   1. env vars (ANTHROPIC_API_KEY, TACO_*, ...)
 *   2. global config: $TACO_HOME/taco.json
 *   3. CLI args (--default-model, ...)
 */

import { isAbsolute, resolve as resolvePath } from "node:path";
import {
    COMMAND_PERMISSION_MODES,
    type CompactionConfig,
    type CustomModelEntry,
    type CustomProviderConfig,
    DEFAULT_COMPACTION_ENABLED,
    DEFAULT_COMPACTION_THRESHOLD,
    type GlobalConfigPatch,
    type InstructionsConfig,
    type LiteThinkingLevel,
    type McpServerConfig,
    type TacoGlobalConfigShape,
} from "@taco-ai/protocol";
import type { ChannelConfig } from "../channels/registry.ts";
import { createLogger } from "../lib/logger.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";
import { extensionSkillPath } from "../runtime/runtimeResources.ts";
import { ConfigStore } from "./configStore.ts";
import {
    mergeCompactionPatch,
    mergeInstructionsPatch,
    type ResolvedCompaction,
    THINKING_LEVELS,
    validateCommandPermissions,
    validateCompactionConfig,
    validateCustomProviders,
    validateInstructionsConfig,
    validateLiteThinkingLevel,
    validateMcpServers,
    validateProviderExtraModels,
    validateProviderHiddenModels,
    validateRetentionDays,
    validateSandboxConfig,
    validateThinkingLevel,
    validateUserAgent,
} from "./configValidators.ts";
import { DEFAULT_PRODUCT_NAME, validateProductName } from "./productIdentity.ts";
import { tacoHome } from "./tacoHome.ts";
import type { SkillDirInput } from "./workspaceConfigSources.ts";

const configStore = new ConfigStore();
const log = createLogger("config");

export {
    mergeCompactionPatch,
    mergeInstructionsPatch,
    type ResolvedCompaction,
    THINKING_LEVELS,
    tacoHome,
    validateCommandPermissions,
    validateCompactionConfig,
    validateCustomProviders,
    validateInstructionsConfig,
    validateMcpServers,
    validateProviderExtraModels,
    validateSandboxConfig,
};

export interface ResolvedTacoConfig {
    defaultModel?: string;
    defaultProvider?: string;
    liteModel?: string;
    liteThinkingLevel?: LiteThinkingLevel;
    sessionsRoot?: string;
    systemPrompt?: string;
    /**
     * Resolved default thinking level. Resolution order: CLI override > global config.
     * `undefined` means "unset", harness falls back to `"off"`.
     */
    defaultThinkingLevel?: ThinkingLevel;
    apiKeys: Record<string, string>;
    /** npm package names to load as sidecar extensions at startup. */
    extensions?: string[];
    /** npm package names to skip loading (taco.json disabledExtensions). */
    disabledExtensions?: string[];
    extensionConfig?: Record<string, unknown>;
    /** Resolved compaction strategy (all fields filled in at parse time, non-optional). */
    compaction: ResolvedCompaction;
    /** Enable user-level memory. `undefined` = default (enabled). */
    memoryEnabled?: boolean;
    artifactRetentionDays?: number;
    /** Validated custom providers. Omitted when empty. */
    customProviders?: CustomProviderConfig[];
    /** User-added models for built-in providers, keyed by provider id. */
    providerExtraModels?: Record<string, CustomModelEntry[]>;
    /** Static model ids hidden on built-in providers, keyed by provider id. */
    providerHiddenModels?: Record<string, string[]>;
    /** IM channel configs loaded from taco.json / CLI. */
    channels?: ChannelConfig[];
    /** MCP servers (validated). Omitted when none are configured. */
    mcpServers?: McpServerConfig[];
    /** Project-context instructions injection (CLAUDE.md / AGENTS.md / DESIGN.md). */
    instructions?: InstructionsConfig;
    /** Custom outbound User-Agent. `undefined` = default `taco/<version>` identity. */
    userAgent?: string;
    /**
     * Product name used in the assistant's system prompt identity line.
     *
     * Resolved at startup and then frozen: a change takes effect on the next
     * restart, not on a configuration refresh.
     */
    productName: string;
}

/** Global config path: $TACO_HOME/taco.json — internal to the config module only */
function tacoGlobalConfigPath(): string {
    return resolvePath(tacoHome(), "taco.json");
}

/**
 * Resolve extension-declared skill directories (`BuiltinManifest.skillDirs`,
 * each a path relative to `resourceRoot()`) into scan inputs, for appending
 * after the workspace skill directories.
 */
export function extensionSkillDirInputs(dirs: readonly string[]): SkillDirInput[] {
    const fwd = (p: string) => p.replace(/\\/g, "/");
    return dirs.map((dir) => ({ path: fwd(extensionSkillPath(dir)), source: "builtin" }));
}

/**
 * Default sessionsRoot resolution.
 *
 * Priority (later overrides earlier):
 *   1. Explicit override argument (already resolved)
 *   2. TACO_SESSIONS_ROOT env
 *   3. Derived from TACO_HOME env / $HOME → `~/.taco/sessions`
 */
export function defaultSessionsRoot(override?: string): string {
    if (override) return resolveAbsolute(override);
    if (process.env.TACO_SESSIONS_ROOT) return resolveAbsolute(process.env.TACO_SESSIONS_ROOT);
    return resolvePath(tacoHome(), "sessions");
}

const loggedWarnings = new Set<string>();

function warnOnce(key: string, message: string): void {
    if (loggedWarnings.has(key)) return;
    loggedWarnings.add(key);
    log.warn(message);
}

/**
 * Pre-3.0 taco.json files may carry top-level `anthropicApiKey` / `openaiApiKey`.
 * 3.0 reads only the `apiKeys` map, so those fields are ignored — the file is
 * left as it is and the user is told to move the key under `apiKeys`.
 */
function warnIgnoredTopLevelApiKeys(raw: TacoGlobalConfigShape): void {
    const legacy = raw as TacoGlobalConfigShape & {
        anthropicApiKey?: unknown;
        openaiApiKey?: unknown;
    };
    const fields: ReadonlyArray<readonly ["anthropicApiKey" | "openaiApiKey", string]> = [
        ["anthropicApiKey", "anthropic"],
        ["openaiApiKey", "openai"],
    ];
    for (const [field, provider] of fields) {
        if (legacy[field] === undefined) continue;
        warnOnce(
            `top-level-api-key:${field}`,
            `taco.json has a top-level ${field}; it is ignored — move it to apiKeys.${provider}`,
        );
    }
}

function loadGlobalConfig(): TacoGlobalConfigShape {
    const raw = configStore.read(tacoGlobalConfigPath());
    warnIgnoredTopLevelApiKeys(raw);
    return raw;
}

/**
 * Resolve the product name: explicit startup parameter > global config > default.
 */
function resolveProductName(startupValue: string | undefined, diskValue: unknown): string {
    if (startupValue !== undefined) {
        return validateProductName(startupValue, "startup parameter") ?? DEFAULT_PRODUCT_NAME;
    }
    try {
        return validateProductName(diskValue, "taco.json") ?? DEFAULT_PRODUCT_NAME;
    } catch (e) {
        log.warn(`invalid productName in taco.json; using the default: ${String(e)}`);
        return DEFAULT_PRODUCT_NAME;
    }
}

/**
 * Merge: cliOverrides > env vars > global config.
 */
export function resolveConfig(
    cliOverrides: Partial<TacoGlobalConfigShape> = {},
): ResolvedTacoConfig {
    const global = loadGlobalConfig();

    return {
        defaultModel: cliOverrides.defaultModel ?? global.defaultModel,
        defaultProvider: cliOverrides.defaultProvider ?? global.defaultProvider,
        liteModel: cliOverrides.liteModel ?? global.liteModel,
        liteThinkingLevel:
            validateLiteThinkingLevel(cliOverrides.liteThinkingLevel, "cli") ??
            validateLiteThinkingLevel(global.liteThinkingLevel, "taco.json") ??
            undefined,
        sessionsRoot: cliOverrides.sessionsRoot ?? global.sessionsRoot,
        systemPrompt: cliOverrides.systemPrompt ?? global.systemPrompt,
        defaultThinkingLevel:
            validateThinkingLevel(cliOverrides.thinkingLevel, "cli") ??
            validateThinkingLevel(global.thinkingLevel, "taco.json") ??
            undefined,
        instructions: cliOverrides.instructions ?? global.instructions,
        apiKeys: {
            ...global.apiKeys,
            anthropic: global.apiKeys?.anthropic ?? "",
            openai: global.apiKeys?.openai ?? "",
            ...(cliOverrides.apiKeys ?? {}),
        },
        extensions: cliOverrides.extensions ?? global.extensions,
        disabledExtensions: cliOverrides.disabledExtensions ?? global.disabledExtensions,
        extensionConfig: global.extensionConfig,
        channels: (cliOverrides.channels ?? global.channels) as ChannelConfig[] | undefined,
        compaction: (() => {
            const cliCompaction = validateCompactionConfig(cliOverrides.compaction, "cli");
            const globalCompaction = validateCompactionConfig(global.compaction, "taco.json");
            return {
                enabled:
                    cliCompaction?.enabled ??
                    globalCompaction?.enabled ??
                    DEFAULT_COMPACTION_ENABLED,
                threshold:
                    cliCompaction?.threshold ??
                    globalCompaction?.threshold ??
                    DEFAULT_COMPACTION_THRESHOLD,
            };
        })(),
        customProviders: validateCustomProviders(global.customProviders, "taco.json"),
        providerExtraModels: validateProviderExtraModels(global.providerExtraModels, "taco.json"),
        providerHiddenModels: validateProviderHiddenModels(
            global.providerHiddenModels,
            "taco.json",
        ),
        mcpServers: validateMcpServers(global.mcpServers, "taco.json"),
        artifactRetentionDays: validateRetentionDays(global.artifactRetentionDays),
        memoryEnabled: cliOverrides.memoryEnabled ?? global.memoryEnabled,
        userAgent: validateUserAgent(global.userAgent, "taco.json"),
        productName: resolveProductName(cliOverrides.productName, global.productName),
    };
}

/** Read the current mcpServers array; empty when unset. */
export function readMcpServers(): McpServerConfig[] {
    return readGlobalConfig().mcpServers ?? [];
}

/**
 * Merge a patch into the on-disk taco.json using an atomic write (tmp file + rename).
 */
export function saveGlobalConfig(patch: GlobalConfigPatch): TacoGlobalConfigShape {
    return updateGlobalConfig(() => patch);
}

/** Non-blocking variant of {@link saveGlobalConfig} for async RPC handlers. */
export function saveGlobalConfigAsync(patch: GlobalConfigPatch): Promise<TacoGlobalConfigShape> {
    return updateGlobalConfigAsync(() => patch);
}

/** Derive collection edits from the latest disk state while holding the config lock. */
export function updateGlobalConfig(
    derivePatch: (current: TacoGlobalConfigShape) => GlobalConfigPatch,
): TacoGlobalConfigShape {
    return configStore.update(tacoGlobalConfigPath(), (current) =>
        mergeGlobalConfigPatch(current, derivePatch(current)),
    );
}

/** Non-blocking variant of {@link updateGlobalConfig} for async RPC handlers. */
export function updateGlobalConfigAsync(
    derivePatch: (current: TacoGlobalConfigShape) => GlobalConfigPatch,
): Promise<TacoGlobalConfigShape> {
    return configStore.updateAsync(tacoGlobalConfigPath(), (current) =>
        mergeGlobalConfigPatch(current, derivePatch(current)),
    );
}

function mergeGlobalConfigPatch(
    current: TacoGlobalConfigShape,
    patch: GlobalConfigPatch,
): TacoGlobalConfigShape {
    if (!patch || typeof patch !== "object") {
        throw new Error("saveGlobalConfig: patch must be an object");
    }
    const next: TacoGlobalConfigShape = { ...current };
    const cleared = <T>(value: T | null): T | undefined => (value === null ? undefined : value);

    if ("defaultModel" in patch) next.defaultModel = cleared(patch.defaultModel);
    if ("defaultProvider" in patch) next.defaultProvider = cleared(patch.defaultProvider);
    if ("liteModel" in patch) next.liteModel = cleared(patch.liteModel);
    if ("liteThinkingLevel" in patch) {
        next.liteThinkingLevel = validateLiteThinkingLevel(patch.liteThinkingLevel, "patch");
    }
    if ("sessionsRoot" in patch) next.sessionsRoot = cleared(patch.sessionsRoot);
    if ("systemPrompt" in patch) next.systemPrompt = cleared(patch.systemPrompt);
    if ("commandPermissions" in patch) {
        next.commandPermissions = validateCommandPermissions(patch.commandPermissions, "patch");
    }
    if ("sandbox" in patch) {
        if (patch.sandbox === undefined) {
            next.sandbox = undefined;
        } else {
            const validated = validateSandboxConfig(patch.sandbox, "patch");
            const base =
                current.sandbox &&
                typeof current.sandbox === "object" &&
                !Array.isArray(current.sandbox)
                    ? current.sandbox
                    : {};
            next.sandbox = validated ? { ...base, ...validated } : undefined;
        }
    }
    if ("commandPermissionsEdit" in patch) {
        if ("commandPermissions" in patch)
            throw new Error("Cannot replace and edit command permissions together");
        const edit = patch.commandPermissionsEdit;
        if (!edit || typeof edit !== "object" || Array.isArray(edit))
            throw new Error("Invalid command permission edit");
        if (edit.mode !== undefined && !COMMAND_PERMISSION_MODES.has(edit.mode))
            throw new Error("Invalid command permission mode");
        if (
            "decisionModel" in edit &&
            edit.decisionModel !== undefined &&
            edit.decisionModel !== null &&
            typeof edit.decisionModel !== "string"
        )
            throw new Error("Invalid permission edit: decisionModel");
        for (const key of ["addAllow", "removeAllow", "addDeny", "removeDeny"] as const) {
            if (
                edit[key] !== undefined &&
                (!Array.isArray(edit[key]) || edit[key].some((rule) => typeof rule !== "string"))
            )
                throw new Error(`Invalid permission edit: ${key}`);
        }
        const latest = validateCommandPermissions(current.commandPermissions, "current");
        const update = (rules: string[], add: string[] = [], remove: string[] = []) => [
            ...new Set([...rules.filter((rule) => !remove.includes(rule)), ...add]),
        ];
        next.commandPermissions = validateCommandPermissions(
            {
                ...latest,
                mode: edit.mode ?? latest.mode,
                allow: update(latest.allow ?? [], edit.addAllow, edit.removeAllow),
                deny: update(latest.deny ?? [], edit.addDeny, edit.removeDeny),
                decisionModel:
                    "decisionModel" in edit
                        ? edit.decisionModel === null
                            ? undefined
                            : edit.decisionModel
                        : latest.decisionModel,
            },
            "patch",
        );
    }
    if ("thinkingLevel" in patch) {
        if (patch.thinkingLevel === undefined || patch.thinkingLevel === null) {
            next.thinkingLevel = undefined;
        } else {
            next.thinkingLevel = validateThinkingLevel(patch.thinkingLevel, "patch");
        }
    }
    if (patch.apiKeys) {
        const merged = { ...(current.apiKeys ?? {}), ...patch.apiKeys };
        // Empty string is the wire sentinel for key removal — don't persist it.
        for (const [key, value] of Object.entries(patch.apiKeys)) {
            if (value === "") delete merged[key];
        }
        next.apiKeys = merged;
    }
    if ("extensions" in patch) next.extensions = patch.extensions;
    if ("disabledExtensions" in patch) next.disabledExtensions = patch.disabledExtensions;
    if ("extensionConfig" in patch) {
        const value = patch.extensionConfig;
        if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
            throw new Error("invalid extensionConfig from patch: expected object");
        }
        next.extensionConfig = value;
    }
    if ("channels" in patch) next.channels = patch.channels;
    if ("customProviders" in patch) {
        next.customProviders = validateCustomProviders(patch.customProviders, "patch");
    }
    if ("providerExtraModels" in patch) {
        next.providerExtraModels = validateProviderExtraModels(patch.providerExtraModels, "patch");
    }
    if ("providerHiddenModels" in patch) {
        next.providerHiddenModels = validateProviderHiddenModels(
            patch.providerHiddenModels,
            "patch",
        );
    }
    if ("mcpServers" in patch) {
        next.mcpServers = validateMcpServers(patch.mcpServers, "patch");
    }
    if ("compaction" in patch) {
        const rawCurrent = (current.compaction ?? {}) as Partial<CompactionConfig>;
        const merged: Partial<CompactionConfig> = {
            enabled:
                patch.compaction?.enabled !== undefined
                    ? patch.compaction.enabled
                    : rawCurrent.enabled,
            threshold:
                patch.compaction?.threshold !== undefined
                    ? patch.compaction.threshold
                    : rawCurrent.threshold,
        };
        next.compaction = mergeCompactionPatch(
            {
                enabled: merged.enabled ?? DEFAULT_COMPACTION_ENABLED,
                threshold: merged.threshold ?? DEFAULT_COMPACTION_THRESHOLD,
            },
            merged,
            "patch",
        );
    }
    if ("artifactRetentionDays" in patch)
        next.artifactRetentionDays = validateRetentionDays(cleared(patch.artifactRetentionDays));
    if ("memoryEnabled" in patch) next.memoryEnabled = patch.memoryEnabled;
    if ("userAgent" in patch) next.userAgent = validateUserAgent(cleared(patch.userAgent), "patch");
    if (patch.productName !== undefined) {
        next.productName = validateProductName(patch.productName, "patch");
    }
    if ("instructions" in patch) {
        if (patch.instructions === undefined) {
            next.instructions = undefined;
        } else {
            next.instructions = mergeInstructionsPatch(
                current.instructions,
                patch.instructions,
                "patch",
            );
        }
    }

    return next;
}

/** Exposes raw read for settings.get handler — behaviour equivalent to `loadGlobalConfig()`, exposed as a public API. */
export function readGlobalConfig(): TacoGlobalConfigShape {
    return loadGlobalConfig();
}

/**
 * Inject apiKeys into process.env (ANTHROPIC_API_KEY / OPENAI_API_KEY / others).
 * pi-ai reads these from env natively.
 * @returns Only the key-value pairs to inject; does not include existing process.env values.
 */
export function injectApiKeysToEnv(apiKeys: Record<string, string>): Record<string, string> {
    const patch: Record<string, string> = {};
    if (apiKeys.anthropic) patch.ANTHROPIC_API_KEY = apiKeys.anthropic;
    if (apiKeys.openai) patch.OPENAI_API_KEY = apiKeys.openai;
    for (const [provider, key] of Object.entries(apiKeys)) {
        if (provider === "anthropic" || provider === "openai") continue;
        if (!key) continue;
        const upper = provider.toUpperCase().replace(/-/g, "_");
        patch[`${upper}_API_KEY`] = key;
    }
    return patch;
}

function resolveAbsolute(p: string): string {
    return isAbsolute(p) ? p : resolvePath(p);
}
