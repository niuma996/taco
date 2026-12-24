/**
 * ModelRegistry — model switching & availability view (pi-native: built-ins and custom providers stay in catalog permanently; availability resolved at request time via lazy key lookup in ProviderKeyStore by id, so adding key takes effect immediately without rebuilding catalog).
 */

import type { MutableModels, Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { basetenProvider } from "@earendil-works/pi-ai/providers/baseten";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { xiaomiProvider } from "@earendil-works/pi-ai/providers/xiaomi";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { zaiCodingCnProvider } from "@earendil-works/pi-ai/providers/zai-coding-cn";
import type { ThinkingLevel } from "@taco-ai/pi-harness";
import type {
    ClassifierModelView,
    CustomModelEntry,
    CustomProviderApi,
    CustomProviderConfig,
    ModelInputKind,
    SessionId,
} from "@taco-ai/protocol";
import { CUSTOM_PROVIDER_APIS } from "@taco-ai/protocol";
import type { Api, Model } from "../pi/types.ts";
import type { SessionRegistry } from "../session/sessionRegistry.ts";
import {
    buildCustomProvider,
    modelInput,
    PI_API_BY_CUSTOM_API,
    resolveModelTokenBudget,
} from "./customProvider.ts";
import type { ProviderKeyStore } from "./providerKeyStore.ts";

export interface ModelInfo {
    provider: string;
    id: string;
    name?: string;
    /** Provenance tag for the settings UI ("builtin" static / "extra" user-added / "custom" provider-owned / "hidden" removed static). */
    origin?: "builtin" | "extra" | "custom" | "hidden";
    /** Context window in tokens — the model's own, or the user's declared value for an added model. */
    contextWindow?: number;
    /** Per-output cap in tokens. */
    maxTokens?: number;
    /** Whether the model reasons before answering, as the user declared it. */
    reasoning?: boolean;
    /** Input kinds — the catalog's own, or only what the user declared for an added model. */
    input?: ModelInputKind[];
}

type ClassifierModelInfo = ClassifierModelView;

/** Per-provider availability view (used by the UI to render provider rows and filter models). */
export interface ProviderInfo {
    /** Provider id. */
    id: string;
    /** Display name. */
    name: string;
    /** Whether a key is configured. */
    configured: boolean;
    /** Whether this is a custom provider. */
    custom: boolean;
    /** Endpoint base URL — read-only for built-ins, shown in the settings UI. */
    baseUrl?: string;
    /** Protocol family — read-only for built-ins, shown in the settings UI. */
    api?: CustomProviderApi;
    /** Models under this provider. */
    models: ModelInfo[];
    /** Decision/classifier models (pi `type: "classifier"`), kept separate from chat `models`. */
    classifierModels?: ClassifierModelInfo[];
}

export interface BuiltinProviderEntry {
    readonly id: string;
    readonly name: string;
    readonly factory: () => Provider;
}

/**
 * BUILTIN_PROVIDER_FACTORIES — curated built-in provider factory table (pure API-key auth, append row to add).
 * All stay registered permanently; keys resolved by provider id via ProviderKeyStore (no env-var name mapping needed, avoiding google→GEMINI name mismatches).
 */
const BUILTIN_PROVIDER_FACTORIES: ReadonlyArray<BuiltinProviderEntry> = [
    { id: "anthropic", name: "Anthropic", factory: () => anthropicProvider() },
    { id: "openai", name: "OpenAI", factory: () => openaiProvider() },
    { id: "google", name: "Google Gemini", factory: () => googleProvider() },
    { id: "xai", name: "xAI (Grok)", factory: () => xaiProvider() },
    { id: "deepseek", name: "DeepSeek", factory: () => deepseekProvider() },
    { id: "moonshotai", name: "Moonshot (Kimi)", factory: () => moonshotaiProvider() },
    { id: "moonshotai-cn", name: "Moonshot CN (Kimi)", factory: () => moonshotaiCnProvider() },
    { id: "kimi-coding", name: "Kimi For Coding", factory: () => kimiCodingProvider() },
    { id: "zai", name: "Z.AI (GLM)", factory: () => zaiProvider() },
    { id: "zai-coding-cn", name: "Z.AI Coding CN (GLM)", factory: () => zaiCodingCnProvider() },
    { id: "minimax", name: "MiniMax", factory: () => minimaxProvider() },
    { id: "minimax-cn", name: "MiniMax CN", factory: () => minimaxCnProvider() },
    { id: "xiaomi", name: "Xiaomi (MiMo)", factory: () => xiaomiProvider() },
    { id: "openrouter", name: "OpenRouter", factory: () => openrouterProvider() },
    { id: "typesafe", name: "TypeSafe", factory: () => typesafeProvider() },
    {
        id: "cloudflare-workers-ai",
        name: "Cloudflare Workers AI",
        factory: () => cloudflareWorkersAIProvider(),
    },
    { id: "baseten", name: "Baseten", factory: () => basetenProvider() },
    {
        id: "vercel-ai-gateway",
        name: "Vercel AI Gateway",
        factory: () => vercelAIGatewayProvider(),
    },
];

/**
 * Registers all built-in providers via idempotent setProvider upsert-by-id (safe from facade construction and ModelRegistry constructor; none ever deleted).
 * extraModels / hiddenModels global list edits applied via withModelEdits.
 */
export function applyBuiltinProviders(
    models: MutableModels,
    builtinProviders: ReadonlyArray<BuiltinProviderEntry> = BUILTIN_PROVIDER_FACTORIES,
    customProviders: readonly CustomProviderConfig[] = [],
    extraModels: Record<string, CustomModelEntry[]> = {},
    hiddenModels: Record<string, string[]> = {},
): void {
    for (const { factory } of builtinProviders) {
        models.setProvider(withModelEdits(factory(), extraModels, hiddenModels));
    }
    for (const cfg of customProviders) {
        models.setProvider(buildCustomProvider(cfg));
    }
}

/**
 * Thinking-level inheritance for added models: on anthropic-messages default 'off' to null (unsupported) because pi otherwise sends thinking:{type:'disabled'} which providers like MiniMax M3.1 reject with 400 requires adaptive thinking (matches Anthropic own catalog off:null).
 * Other APIs keep template map (off:null there suppresses disable param so off would still think).
 */
function extraThinkingLevelMap(
    template: Model<Api>,
): Pick<Model<Api>, "thinkingLevelMap"> | Record<string, never> {
    if (template.api === "anthropic-messages") {
        // The template's own mapping wins when it names an "off" level.
        return { thinkingLevelMap: { off: null, ...(template.thinkingLevelMap ?? {}) } };
    }
    return template.thinkingLevelMap ? { thinkingLevelMap: template.thinkingLevelMap } : {};
}

/**
 * extraModelTemplate — static model an added model inherits from: first reasoning model on first model's api, else first model. Catalog alphabetical so OpenAI first is gpt-4 (non-reasoning, 8k cap) while new ids are usually thinking (entry.reasoning overrides).
 * Not largest output cap (MiniMax added model could inherit M3's 512k and be rejected).
 */
function extraModelTemplate(base: Provider): Model<Api> | undefined {
    const statics = base.getModels();
    const first = statics[0];
    if (!first) return undefined;
    return statics.find((m) => m.api === first.api && m.reasoning) ?? first;
}

/**
 * Convert user-added model entry to built-in chat Model inheriting api/baseUrl/reasoning/maxTokens/compat from extraModelTemplate.
 * Inheriting reasoning avoids marking a thinking model false (which leaves pi unable to disable thinking → provider thinks by default and eats short output budget).
 */
function toExtraModel(entry: CustomModelEntry, base: Provider): Model<Api> | undefined {
    const template = extraModelTemplate(base);
    if (!template) return undefined;
    const { contextWindow, maxTokens } = resolveModelTokenBudget(entry, template.maxTokens);
    return {
        id: entry.id,
        name: entry.name ?? entry.id,
        api: template.api,
        provider: base.id,
        baseUrl: template.baseUrl,
        reasoning: entry.reasoning ?? template.reasoning,
        // Protocol quirks belong to the api implementation the added model
        // shares: without the template's compat, pi would send budget-based
        // thinking to a model that only accepts effort levels.
        ...(template.compat ? { compat: template.compat } : {}),
        ...extraThinkingLevelMap(template),
        // Declared, never inherited: the template is picked for its api and
        // thinking support, not for whether this hand-added id sees images.
        input: modelInput(entry),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens,
    };
}

/**
 * withModelEdits — applies hidden/extra model edits to built-in Provider: spread wrapper overrides own getModels/getAllModels while keeping base closures.
 * Hiding filters static list only; user extra sharing a hidden static id survives (extras and removals independent).
 */
function withModelEdits(
    base: Provider,
    extraModels: Record<string, CustomModelEntry[]>,
    hiddenModels: Record<string, string[]>,
): Provider {
    const staticIds = new Set(base.getModels().map((m) => m.id));
    const hiddenIds = new Set(hiddenModels[base.id] ?? []);
    const extras = (extraModels[base.id] ?? [])
        // A manually entered extra must not create a second model with the
        // same id as pi's static catalog. The static entry remains canonical.
        .filter((e) => !staticIds.has(e.id) || hiddenIds.has(e.id))
        .map((e) => toExtraModel(e, base))
        .filter((m): m is Model<Api> => m !== undefined);
    const hidden = hiddenModels[base.id];
    if (extras.length === 0 && (!hidden || hidden.length === 0)) return base;
    const staticModels = (): Array<Model<Api>> =>
        hidden?.length
            ? (base.getModels() as Array<Model<Api>>).filter((m) => !hidden.includes(m.id))
            : (base.getModels() as Array<Model<Api>>);
    return {
        ...base,
        getModels: () => [...staticModels(), ...extras],
        // pi's Provider.getAllModels is optional; fall back to getModels.
        getAllModels: () => [
            ...((base.getAllModels?.() as Array<Model<Api>>) ?? base.getModels()).filter(
                (m) => !hidden?.length || !hidden.includes(m.id),
            ),
            ...extras,
        ],
    };
}

/** Maps a pi api string back to the taco protocol family (inverse of PI_API_BY_CUSTOM_API). */
function fromPiApi(api: Api): CustomProviderApi | undefined {
    return CUSTOM_PROVIDER_APIS.find((family) => PI_API_BY_CUSTOM_API[family] === api);
}

/** Catalog-discovery protocol: custom families plus Gemini's native /models API (built-ins only). */
export type ProviderDiscoveryApi = CustomProviderApi | "gemini";

/**
 * Resolve a registered provider's `{ baseUrl, api }` for model discovery
 * (providers.listModels). Custom providers carry both on their config;
 * built-ins expose baseUrl on the Provider (falling back to the first static
 * model) and the protocol family is derived from the first static model's api.
 */
export function resolveProviderEndpoint(
    providerId: string,
    customProviders: readonly CustomProviderConfig[],
    builtinProviders: ReadonlyArray<BuiltinProviderEntry> = BUILTIN_PROVIDER_FACTORIES,
): { baseUrl: string; api: ProviderDiscoveryApi } | undefined {
    const custom = customProviders.find((c) => c.id === providerId);
    if (custom) return { baseUrl: custom.baseUrl, api: custom.api };
    const builtin = builtinProviders.find((b) => b.id === providerId);
    if (!builtin) return undefined;
    const provider = builtin.factory();
    const template = provider.getModels()[0];
    const baseUrl = provider.baseUrl ?? template?.baseUrl;
    const api =
        template?.api === "google-generative-ai"
            ? "gemini"
            : template
              ? fromPiApi(template.api)
              : undefined;
    if (!baseUrl || !api) return undefined;
    return { baseUrl, api };
}

/**
 * Build the pi Provider a session would stream through for `providerId`:
 * a custom provider from its config, or a built-in with the user's
 * extras/hides applied (same wrapper the catalog registers). Used by
 * providers.testConnection so a probe can target any model the picker offers.
 */
export function resolveProvider(
    providerId: string,
    customProviders: readonly CustomProviderConfig[],
    extraModels: Record<string, CustomModelEntry[]> = {},
    hiddenModels: Record<string, string[]> = {},
    builtinProviders: ReadonlyArray<BuiltinProviderEntry> = BUILTIN_PROVIDER_FACTORIES,
): Provider | undefined {
    const custom = customProviders.find((c) => c.id === providerId);
    if (custom) return buildCustomProvider(custom);
    const builtin = builtinProviders.find((b) => b.id === providerId);
    if (!builtin) return undefined;
    return withModelEdits(builtin.factory(), extraModels, hiddenModels);
}

export interface ModelRegistryOptions {
    readonly models: MutableModels;
    readonly sessionRegistry: SessionRegistry;
    /**
     * Process-level key store, used by `listConfiguredProviders` for the
     * availability check. Required — the constructor never reads
     * `process.env` directly so the test surface cannot be influenced by
     * ambient shell state. Production builds it unconditionally; tests pass
     * a fresh `ProviderKeyStore({})` (or seeded with the keys the case needs).
     */
    readonly providerKeyStore: ProviderKeyStore;
    /** Built-in providers — overrideable for tests; defaults to BUILTIN_PROVIDER_FACTORIES. */
    readonly builtinProviders?: ReadonlyArray<BuiltinProviderEntry>;
    /** Custom provider configs (injected into the catalog + shown in the availability view). */
    readonly customProviders?: readonly CustomProviderConfig[];
    /** User-added models for built-in providers (global config `providerExtraModels`). */
    readonly providerExtraModels?: Record<string, CustomModelEntry[]>;
    /** Static model ids hidden on built-in providers (global config `providerHiddenModels`). */
    readonly providerHiddenModels?: Record<string, string[]>;
    /**
     * When false, skip the constructor's built-in + custom provider registration.
     * Used by WorkspaceRuntime, which registers providers itself so the
     * defaultModel lookup can resolve before SessionRegistry is constructed.
     * `setProvider` is idempotent, so registering twice is harmless — but doing
     * the work exactly once avoids running the provider factories twice on
     * every workspace boot. Defaults to true.
     */
    readonly registerProviders?: boolean;
}

export class ModelRegistry {
    readonly models: MutableModels;
    private readonly sessionRegistry: SessionRegistry;
    private readonly providerKeyStore: ProviderKeyStore;
    private readonly builtinProviders: ReadonlyArray<BuiltinProviderEntry>;
    private customProviders: readonly CustomProviderConfig[];
    private extraModels: Record<string, CustomModelEntry[]>;
    private hiddenModels: Record<string, string[]>;

    constructor(options: ModelRegistryOptions) {
        this.models = options.models;
        this.sessionRegistry = options.sessionRegistry;
        this.providerKeyStore = options.providerKeyStore;
        this.builtinProviders = options.builtinProviders ?? BUILTIN_PROVIDER_FACTORIES;
        this.customProviders = options.customProviders ?? [];
        this.extraModels = options.providerExtraModels ?? {};
        this.hiddenModels = options.providerHiddenModels ?? {};

        // At startup: register all built-in + custom providers permanently. Built-ins
        // are never added or removed afterwards; runtime custom-provider changes
        // go through `setCustomProviders`.
        // WorkspaceRuntime pre-registers to unblock defaultModel lookup, so it
        // passes registerProviders:false to avoid running the factories twice.
        if (options.registerProviders !== false) {
            applyBuiltinProviders(
                this.models,
                this.builtinProviders,
                this.customProviders,
                this.extraModels,
                this.hiddenModels,
            );
        }
    }

    /**
     * Atomically swap the custom-provider set (after settings.write changes
     * `customProviders`). Delete old providers no longer in the new set,
     * upsert each provider in the new set. Only `custom:` ids are touched.
     *
     * NOT thread-safe. Callers must serialize `setCustomProviders` on the same
     * `ModelRegistry` — the `settings.write` handler is single-flight async/await.
     */
    setCustomProviders(next: readonly CustomProviderConfig[]): void {
        const nextIds = new Set(next.map((c) => c.id));
        for (const old of this.customProviders) {
            if (!nextIds.has(old.id)) this.models.deleteProvider(old.id);
        }
        for (const cfg of next) {
            this.models.setProvider(buildCustomProvider(cfg));
        }
        this.customProviders = next;
    }

    /**
     * Atomically swap the user's model-list edits for built-in providers (after
     * settings.write changes `providerExtraModels` / `providerHiddenModels`).
     * Re-registers every built-in with the wrapper applied — setProvider is
     * idempotent upsert, and already-resolved session Model objects are
     * unaffected. Both maps are re-applied together: a hide filters the static
     * list the same wrapper appends extras to, so swapping one alone would
     * silently drop the other's effect.
     */
    setProviderModelEdits(
        extras: Record<string, CustomModelEntry[]>,
        hidden: Record<string, string[]>,
    ): void {
        this.extraModels = extras;
        this.hiddenModels = hidden;
        for (const { factory } of this.builtinProviders) {
            this.models.setProvider(withModelEdits(factory(), extras, hidden));
        }
    }

    /** Lists every model in the catalog (across all permanent providers). */
    listAvailableModels(provider?: string): ModelInfo[] {
        const all = this.models.getModels(provider);
        return all.map((m) => ({
            provider: m.provider,
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow,
            maxTokens: m.maxTokens,
            input: [...m.input],
        }));
    }

    /**
     * Availability view: each built-in provider with a `configured` flag and
     * its model list. For the UI's provider rows and "available models"
     * filter. Catalog is unchanged — this is computed purely on read.
     */
    listConfiguredProviders(): ProviderInfo[] {
        const builtins: ProviderInfo[] = this.builtinProviders.map(({ id, name, factory }) => {
            const staticIds = new Set(
                factory()
                    .getModels()
                    .map((m) => m.id),
            );
            const hiddenIdsForProvider = new Set(this.hiddenModels[id] ?? []);
            const extraIds = new Set(
                (this.extraModels[id] ?? [])
                    .filter((e) => !staticIds.has(e.id) || hiddenIdsForProvider.has(e.id))
                    .map((e) => e.id),
            );
            // An added model reports the window the user *declared*, not the
            // catalog's effective one: the effective value is the server-side
            // default, and the settings UI would otherwise write that default
            // into the config on every save.
            const declaredExtras = new Map((this.extraModels[id] ?? []).map((e) => [e.id, e]));
            const models: ModelInfo[] = this.listAvailableModels(id).map((m) => {
                if (!extraIds.has(m.id)) {
                    return { ...m, origin: "builtin" as const };
                }
                const { contextWindow: _w, maxTokens: _t, reasoning: _r, input: _i, ...rest } = m;
                const declared = declaredExtras.get(m.id);
                return {
                    ...rest,
                    origin: "extra" as const,
                    ...(declared?.contextWindow === undefined
                        ? {}
                        : { contextWindow: declared.contextWindow }),
                    ...(declared?.maxTokens === undefined ? {} : { maxTokens: declared.maxTokens }),
                    // Only the declared value: an inherited default is the
                    // provider's business, and writing it back would pin the
                    // model to today's catalog.
                    ...(declared?.reasoning === undefined ? {} : { reasoning: declared.reasoning }),
                    ...(declared?.input === undefined ? {} : { input: declared.input }),
                };
            });
            // One factory instance serves both reads below: the endpoint the
            // settings UI displays, and the static list the hidden ids filter.
            const built = factory();
            const template = built.getModels()[0];
            const api = template ? fromPiApi(template.api) : undefined;
            const baseUrl =
                built.baseUrl ?? template?.baseUrl ?? built.getAllModels?.()?.[0]?.baseUrl;
            const classifierModels: ClassifierModelInfo[] = this.models
                .getModelsOfType("classifier", id)
                .map((m) => ({
                    provider: m.provider,
                    id: m.id,
                    name: m.name,
                    api: m.api,
                    contextWindow: m.contextWindow,
                }));
            // Hidden statics are filtered out of the catalog, so read them off
            // the factory's own list — the settings UI offers them for restore.
            const hiddenIds = this.hiddenModels[id] ?? [];
            if (hiddenIds.length > 0) {
                const hiddenSet = new Set(hiddenIds);
                for (const m of built.getModels()) {
                    if (hiddenSet.has(m.id)) {
                        models.push({
                            provider: m.provider,
                            id: m.id,
                            name: m.name,
                            origin: "hidden" as const,
                            contextWindow: m.contextWindow,
                            maxTokens: m.maxTokens,
                            input: [...m.input],
                        });
                    }
                }
            }
            return {
                id,
                name,
                configured: this.providerKeyStore.has(id),
                custom: false,
                baseUrl,
                api,
                models,
                ...(classifierModels.length > 0 ? { classifierModels } : {}),
            };
        });
        const customs: ProviderInfo[] = this.customProviders.map((cfg) => {
            // Same rule as the built-in extras: report the declared window,
            // not the effective default.
            const declaredModels = new Map(cfg.models.map((m) => [m.id, m]));
            return {
                id: cfg.id,
                name: cfg.name,
                configured: this.providerKeyStore.has(cfg.id),
                custom: true,
                baseUrl: cfg.baseUrl,
                api: cfg.api,
                models: this.listAvailableModels(cfg.id).map((m) => {
                    const { contextWindow: _w, maxTokens: _t, input: _i, ...rest } = m;
                    const declared = declaredModels.get(m.id);
                    return {
                        ...rest,
                        origin: "custom" as const,
                        ...(declared?.contextWindow === undefined
                            ? {}
                            : { contextWindow: declared.contextWindow }),
                        ...(declared?.maxTokens === undefined
                            ? {}
                            : { maxTokens: declared.maxTokens }),
                        ...(declared?.input === undefined ? {} : { input: declared.input }),
                    };
                }),
            };
        });
        return [...builtins, ...customs];
    }

    /** Switches a session to {provider, modelId}. */
    async setSessionModel(sessionId: SessionId, provider: string, modelId: string): Promise<void> {
        const attached = this.sessionRegistry.getAttached(sessionId);
        if (!attached) {
            throw new Error(`session not attached: ${sessionId}`);
        }
        const newModel = this.models.getModel(provider, modelId);
        if (!newModel) {
            throw new Error(`unknown model: ${provider}/${modelId}`);
        }
        await attached.setModel(newModel);
    }

    /** Switches thinking level on an attached session at runtime. */
    async setSessionThinkingLevel(sessionId: SessionId, level: ThinkingLevel): Promise<void> {
        const attached = this.sessionRegistry.getAttached(sessionId);
        if (!attached) {
            throw new Error(`session not attached: ${sessionId}`);
        }
        await attached.setThinkingLevel(level);
    }
}
