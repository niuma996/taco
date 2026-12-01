import type { ChannelConfig } from "../channels/registry.ts";
import { type ResolvedTacoConfig, readGlobalConfig, resolveConfig } from "../config/config.ts";
import { DEFAULT_PRODUCT_NAME, validateProductName } from "../config/productIdentity.ts";
import { createLogger } from "../lib/logger.ts";
import { resolveProvider, resolveProviderEndpoint } from "../runtime/models/modelRegistry.ts";
import type { ProviderKeyStore } from "../runtime/models/providerKeyStore.ts";
import { setRequestIdentity } from "../runtime/requestIdentity.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import type { WorkspaceDefaults } from "./workspaceFactory.ts";

const log = createLogger("sidecar");

export interface RuntimeConfigurationOptions
    extends Partial<Omit<WorkspaceDefaults, "productName" | "defaultModel">> {
    /** Model id resolved against the effective provider catalog. */
    defaultModel?: string;
    /**
     * Startup override for project-context instructions in new workspaces.
     * Falls back to resolved configuration; refresh also updates live workspaces.
     */
    instructionsConfig?: WorkspaceDefaults["instructionsConfig"];
    /**
     * Process-wide credentials shared by all workspace model registries.
     * Production creates it from taco.json; tests and embedders may provide a
     * fresh store and seed it explicitly.
     */
    providerKeyStore: ProviderKeyStore;
    /** Re-resolve disk configuration with the entry point's CLI overrides. */
    resolveConfig?: () => ResolvedTacoConfig;
    /**
     * Initial IM channel configuration. ChannelFactory uses the configured
     * manifest name to create each channel; configuration refresh does not restart them.
     */
    channels?: readonly ChannelConfig[];
}

type ConfigurableRuntime = Pick<
    WorkspaceRuntime,
    | "setCustomProviders"
    | "setProviderModelEdits"
    | "setDefaultModel"
    | "updateInstructionsConfig"
    | "invalidateCompactionCache"
>;

type EffectiveWorkspaceDefaults = WorkspaceDefaults &
    Required<
        Pick<WorkspaceDefaults, "customProviders" | "providerExtraModels" | "providerHiddenModels">
    >;

interface RuntimeConfigurationHooks {
    runtimes(): Iterable<ConfigurableRuntime>;
    onModelsChanged(): void;
}

/** Owns the resolved disk snapshot and applies changes without replacing live runtimes. */
export class RuntimeConfiguration {
    private readonly resolve: () => ResolvedTacoConfig;
    private readonly providerKeyStore: ProviderKeyStore;
    private snapshot: ResolvedTacoConfig;
    private readonly defaults: EffectiveWorkspaceDefaults;
    readonly startupChannels?: readonly ChannelConfig[];

    constructor(
        options: RuntimeConfigurationOptions,
        private readonly hooks: RuntimeConfigurationHooks,
    ) {
        const resolve =
            options.resolveConfig ??
            (() =>
                resolveConfig({
                    defaultModel: options.defaultModel,
                    defaultProvider: options.defaultProvider,
                    systemPrompt: options.systemPrompt,
                    thinkingLevel: options.defaultThinkingLevel,
                    compaction: options.compaction,
                    memoryEnabled: options.memoryEnabled,
                    instructions: options.instructionsConfig,
                }));
        const config = resolve();
        this.resolve = resolve;
        this.snapshot = config;
        // Preserve startup overrides, including explicit undefined for spread-based fields.
        const { sessionsRoot, channels } = { ...config, ...options };
        this.startupChannels = channels;
        this.defaults = {
            sessionsRoot,
            defaultModel: options.defaultModel ?? config.defaultModel,
            defaultProvider: options.defaultProvider ?? config.defaultProvider,
            systemPrompt: options.systemPrompt ?? config.systemPrompt,
            defaultThinkingLevel: options.defaultThinkingLevel ?? config.defaultThinkingLevel,
            compaction: options.compaction ?? config.compaction,
            memoryEnabled: options.memoryEnabled ?? config.memoryEnabled,
            instructionsConfig: options.instructionsConfig ?? config.instructions,
            customProviders: options.customProviders ?? config.customProviders ?? [],
            providerExtraModels: options.providerExtraModels ?? config.providerExtraModels ?? {},
            providerHiddenModels: options.providerHiddenModels ?? config.providerHiddenModels ?? {},
            mcpServers: options.mcpServers ?? config.mcpServers ?? [],
            // Existing and future workspaces use the same identity until restart.
            productName:
                validateProductName(config.productName, "startup configuration") ??
                DEFAULT_PRODUCT_NAME,
        };
        setRequestIdentity({ userAgent: config.userAgent });
        this.providerKeyStore = options.providerKeyStore;
        // Empty disk entries must not erase credentials seeded by an embedded host at startup.
        this.providerKeyStore.update(
            Object.fromEntries(Object.entries(config.apiKeys).filter(([, value]) => value !== "")),
        );
    }

    get artifactRetentionDays(): number | undefined {
        return this.snapshot.artifactRetentionDays;
    }

    get workspaceDefaults(): Readonly<WorkspaceDefaults> {
        return this.defaults;
    }

    refresh(): ResolvedTacoConfig | undefined {
        let next: ResolvedTacoConfig;
        try {
            next = this.resolve();
        } catch (error) {
            log.warn(
                "config refresh failed; retaining the last valid runtime configuration",
                String(error),
            );
            return;
        }
        // Compare resolved snapshots rather than defaults with host overrides applied.
        const previous = this.snapshot;
        const changed = (key: keyof ResolvedTacoConfig) =>
            JSON.stringify(next[key]) !== JSON.stringify(previous[key]);
        const keysChanged = changed("apiKeys");
        const customChanged = changed("customProviders");
        const editsChanged = changed("providerExtraModels") || changed("providerHiddenModels");
        const catalogChanged = customChanged || editsChanged;
        const defaults = this.defaults;
        if (keysChanged) {
            const removed = Object.fromEntries(
                Object.keys(previous.apiKeys)
                    .filter((key) => !(key in next.apiKeys))
                    .map((key) => [key, ""]),
            );
            this.providerKeyStore.update({ ...removed, ...next.apiKeys });
        }
        if (customChanged) {
            defaults.customProviders = next.customProviders ?? [];
            for (const ws of this.hooks.runtimes()) ws.setCustomProviders(defaults.customProviders);
        }
        if (editsChanged) {
            defaults.providerExtraModels = next.providerExtraModels ?? {};
            defaults.providerHiddenModels = next.providerHiddenModels ?? {};
            for (const ws of this.hooks.runtimes()) {
                ws.setProviderModelEdits(
                    defaults.providerExtraModels,
                    defaults.providerHiddenModels,
                );
            }
        }
        // The default model can only be resolved after catalog reconciliation.
        if (changed("defaultModel") || changed("defaultProvider") || catalogChanged) {
            defaults.defaultModel = next.defaultModel;
            defaults.defaultProvider = next.defaultProvider;
            for (const ws of this.hooks.runtimes())
                ws.setDefaultModel(next.defaultModel, next.defaultProvider);
        }
        if (changed("instructions")) {
            defaults.instructionsConfig = next.instructions;
            for (const ws of this.hooks.runtimes()) ws.updateInstructionsConfig(next.instructions);
        }
        if (changed("compaction")) {
            defaults.compaction = next.compaction;
            this.invalidateCompactionCaches();
        }
        // Construction-only defaults: disposing runtimes here could abort turns or deadlock self-RPC.
        if (changed("memoryEnabled")) defaults.memoryEnabled = next.memoryEnabled;
        if (changed("systemPrompt")) defaults.systemPrompt = next.systemPrompt;
        if (changed("defaultThinkingLevel"))
            defaults.defaultThinkingLevel = next.defaultThinkingLevel;
        if (changed("mcpServers")) defaults.mcpServers = next.mcpServers ?? [];
        if (changed("userAgent")) setRequestIdentity({ userAgent: next.userAgent });
        if (keysChanged || catalogChanged) this.hooks.onModelsChanged();
        this.snapshot = next;
        return next;
    }

    getProviderEndpoint(providerId: string) {
        return resolveProviderEndpoint(providerId, this.defaults.customProviders);
    }

    buildProvider(providerId: string) {
        const { customProviders, providerExtraModels, providerHiddenModels } = this.defaults;
        return resolveProvider(
            providerId,
            customProviders,
            providerExtraModels,
            providerHiddenModels,
        );
    }

    invalidateCompactionCaches(): void {
        for (const ws of this.hooks.runtimes()) ws.invalidateCompactionCache();
    }

    /** Update future builds without changing the MCP toolsets leased by live workspaces. */
    reloadMcpServers(): void {
        this.defaults.mcpServers = readGlobalConfig().mcpServers ?? [];
    }
}
