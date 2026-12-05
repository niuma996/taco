import type {
    AnthropicCompatibility,
    CustomModelEntry,
    CustomProviderApi,
    CustomProviderConfig,
    ProviderView,
} from "@taco-ai/protocol";
import { CUSTOM_PROVIDER_PREFIX } from "@taco-ai/protocol";
import { parseModelWindow } from "../../lib/modelWindow.ts";

/**
 * Default Anthropic compatibility switches when creating a new custom provider
 * in the UI. Edit mode reads the provider's actual configured values instead,
 * so existing configs never show a switch as ON while the daemon runs OFF.
 */
const DEFAULT_NEW_ANTHROPIC_COMPATIBILITY = {
    forceAdaptiveThinking: true,
    allowEmptySignature: true,
    supportsThinkingOff: true,
} as const;

export const WINDOW_PRESETS = [32_000, 128_000, 200_000, 256_000, 512_000, 1_000_000] as const;
export const WINDOW_DEFAULT = "default";
export const WINDOW_CUSTOM = "custom";

export interface ProviderModelDraft extends CustomModelEntry {
    images: "unchanged" | "on" | "off";
    windowDraft: string;
    windowMode: string;
}

export interface ProviderFormDraft {
    id: string;
    name: string;
    api: CustomProviderApi;
    baseUrl: string;
    keyInput: string;
    anthropicCompatibility: {
        forceAdaptiveThinking: boolean;
        allowEmptySignature: boolean;
        supportsThinkingOff: boolean;
    };
    models: ProviderModelDraft[];
    hidden: string[];
    manualId: string;
}

export function modelDraft(model: CustomModelEntry): ProviderModelDraft {
    return {
        ...model,
        images: "unchanged",
        windowDraft: model.contextWindow?.toString() ?? "",
        windowMode:
            model.contextWindow === undefined
                ? WINDOW_DEFAULT
                : WINDOW_PRESETS.some((preset) => preset === model.contextWindow)
                  ? String(model.contextWindow)
                  : WINDOW_CUSTOM,
    };
}

export function modelPayload({
    images,
    windowDraft,
    windowMode: _mode,
    ...model
}: ProviderModelDraft): CustomModelEntry {
    const contextWindow = parseModelWindow(windowDraft);
    // Keep existing property positions: ProviderSection compares serialized extras.
    const result = { ...model };
    if (contextWindow === undefined) delete result.contextWindow;
    else result.contextWindow = contextWindow;
    if (images === "unchanged") return result;
    const { input: _input, ...rest } = result;
    return images === "on" ? { ...rest, input: ["text", "image"] } : rest;
}

/**
 * Assemble the provider-level `anthropicCompatibility` payload to persist.
 * Writes explicit booleans for create-mode defaults that differ from unset
 * runtime behavior (`forceAdaptiveThinking`, `allowEmptySignature`), persists
 * `supportsThinkingOff` when disabled or previously declared, and avoids
 * introducing noise on legacy edit saves when flags stay at their defaults.
 */
export function buildAnthropicCompatibility(
    draft: ProviderFormDraft["anthropicCompatibility"],
    existing: AnthropicCompatibility | undefined,
    isCreate: boolean,
): AnthropicCompatibility | undefined {
    const merged: AnthropicCompatibility = {
        ...existing,
        ...(draft.forceAdaptiveThinking || existing?.forceAdaptiveThinking !== undefined || isCreate
            ? { forceAdaptiveThinking: draft.forceAdaptiveThinking }
            : {}),
        ...(draft.allowEmptySignature || existing?.allowEmptySignature !== undefined || isCreate
            ? { allowEmptySignature: draft.allowEmptySignature }
            : {}),
        ...(!draft.supportsThinkingOff || existing?.supportsThinkingOff !== undefined
            ? { supportsThinkingOff: draft.supportsThinkingOff }
            : {}),
    };
    return Object.keys(merged).length > 0 ? merged : undefined;
}

export function providerDefaults(
    provider?: ProviderView,
    cfg?: CustomProviderConfig,
): ProviderFormDraft {
    const isCreate = provider === undefined;
    const custom = isCreate || provider.custom;
    const models = custom
        ? (cfg?.models ?? [])
        : provider.models
              .filter((model) => model.origin === "extra")
              .map(
                  (model): CustomModelEntry => ({
                      id: model.id,
                      // The catalog substitutes the id for an undeclared display name.
                      ...(model.name !== undefined && model.name !== model.id
                          ? { name: model.name }
                          : {}),
                      ...(model.contextWindow === undefined
                          ? {}
                          : { contextWindow: model.contextWindow }),
                      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
                      ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
                      ...(model.input === undefined ? {} : { input: model.input }),
                  }),
              );
    return {
        id: cfg?.id ?? `${CUSTOM_PROVIDER_PREFIX}${crypto.randomUUID().slice(0, 8)}`,
        name: cfg?.name ?? "",
        api: cfg?.api ?? "chatcomplete",
        baseUrl: cfg?.baseUrl ?? "",
        keyInput: "",
        anthropicCompatibility: isCreate
            ? { ...DEFAULT_NEW_ANTHROPIC_COMPATIBILITY }
            : {
                  forceAdaptiveThinking:
                      cfg?.anthropicCompatibility?.forceAdaptiveThinking === true,
                  allowEmptySignature: cfg?.anthropicCompatibility?.allowEmptySignature === true,
                  supportsThinkingOff: cfg?.anthropicCompatibility?.supportsThinkingOff !== false,
              },
        models: models.map(modelDraft),
        hidden: custom
            ? []
            : provider.models.filter((model) => model.origin === "hidden").map((model) => model.id),
        manualId: "",
    };
}
