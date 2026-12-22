/**
 * Custom provider construction — `CustomProviderConfig` → pi-ai `Provider`.
 *
 * Protocol mapping: "chatcomplete" → openai-completions,
 * "response" → openai-responses, "anthropic" → anthropic-messages.
 *
 * `cost` fields are all 0 — no visibility into third-party pricing.
 * `auth` uses `envApiKeyAuth` with an empty `envVars` list; the key is
 * supplied by the injected `ProviderKeyStore` keyed by `cfg.id`.
 */

import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { createProvider, envApiKeyAuth } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type {
    AnthropicCompatibility,
    CustomModelEntry,
    CustomProviderApi,
    CustomProviderConfig,
} from "@taco-ai/protocol";

/** Default contextWindow for custom models. */
export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 256_000;
/** Default maxTokens for custom models. */
export const DEFAULT_CUSTOM_MAX_TOKENS = 8_192;

/** Maps `CustomProviderApi` to the pi api string. */
export const PI_API_BY_CUSTOM_API = {
    chatcomplete: "openai-completions",
    response: "openai-responses",
    anthropic: "anthropic-messages",
} as const satisfies Record<CustomProviderApi, Api>;

/** Maps `CustomProviderApi` to the pi `ProviderStreams` constructor. */
function toApiStreams(api: CustomProviderApi) {
    const streams = {
        chatcomplete: openAICompletionsApi,
        response: openAIResponsesApi,
        anthropic: anthropicMessagesApi,
    } satisfies Record<CustomProviderApi, () => unknown>;
    return streams[api]();
}

/**
 * The input kinds a user-added model accepts: what the user declared, text
 * only otherwise. Text is always included — pi cannot send a turn to a model
 * that takes no text.
 */
export function modelInput(entry: CustomModelEntry): ("text" | "image")[] {
    return entry.input?.includes("image") ? ["text", "image"] : ["text"];
}

/**
 * Maps `CustomModelEntry` to a pi-ai `Model`. `input` and `reasoning` are the
 * user's own claims, since a custom endpoint exposes no catalog to read them
 * from.
 */
function mergedAnthropicCompatibility(
    entry: CustomModelEntry,
    cfg: CustomProviderConfig,
): AnthropicCompatibility | undefined {
    if (cfg.api !== "anthropic") return undefined;
    return { ...cfg.anthropicCompatibility, ...entry.anthropicCompatibility };
}

/**
 * Declared Anthropic gateway capabilities. Absent flags stay absent so an
 * unconfigured custom model keeps pi's current request shape.
 */
function anthropicModelShape(compatibility: AnthropicCompatibility | undefined) {
    if (!compatibility) return {};
    const compat = {
        ...(compatibility.forceAdaptiveThinking === true ? { forceAdaptiveThinking: true } : {}),
        ...(compatibility.allowEmptySignature === true ? { allowEmptySignature: true } : {}),
    };
    return {
        ...(Object.keys(compat).length > 0 ? { compat } : {}),
        ...(compatibility.supportsThinkingOff === false ? { thinkingLevelMap: { off: null } } : {}),
    };
}

/**
 * Resolve `contextWindow` and `maxTokens` for a user-declared model entry.
 * Invalid non-positive or non-integer values fall back safely; an inherited or
 * default `maxTokens` is capped to `contextWindow`, while a valid explicit
 * `entry.maxTokens` is honored verbatim.
 */
export function resolveModelTokenBudget(
    entry: CustomModelEntry,
    fallbackMaxTokens: number = DEFAULT_CUSTOM_MAX_TOKENS,
): { contextWindow: number; maxTokens: number } {
    const contextWindow =
        typeof entry.contextWindow === "number" &&
        Number.isInteger(entry.contextWindow) &&
        entry.contextWindow > 0
            ? entry.contextWindow
            : DEFAULT_CUSTOM_CONTEXT_WINDOW;
    const explicitMax =
        typeof entry.maxTokens === "number" &&
        Number.isInteger(entry.maxTokens) &&
        entry.maxTokens > 0
            ? entry.maxTokens
            : undefined;
    const fallbackMax =
        Number.isInteger(fallbackMaxTokens) && fallbackMaxTokens > 0
            ? fallbackMaxTokens
            : DEFAULT_CUSTOM_MAX_TOKENS;
    return {
        contextWindow,
        maxTokens: explicitMax ?? Math.min(fallbackMax, contextWindow),
    };
}

function toModel(entry: CustomModelEntry, cfg: CustomProviderConfig): Model<Api> {
    const { contextWindow, maxTokens } = resolveModelTokenBudget(entry);
    return {
        id: entry.id,
        name: entry.name ?? entry.id,
        api: PI_API_BY_CUSTOM_API[cfg.api],
        provider: cfg.id,
        baseUrl: cfg.baseUrl,
        reasoning: entry.reasoning ?? false,
        input: modelInput(entry),
        ...anthropicModelShape(mergedAnthropicCompatibility(entry, cfg)),
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens,
    };
}

/** Builds a custom `Provider`. */
export function buildCustomProvider(cfg: CustomProviderConfig): Provider {
    return createProvider({
        id: cfg.id,
        name: cfg.name,
        baseUrl: cfg.baseUrl,
        auth: { apiKey: envApiKeyAuth(`${cfg.name} API key`, []) },
        models: cfg.models.map((m) => toModel(m, cfg)),
        api: toApiStreams(cfg.api),
    });
}
