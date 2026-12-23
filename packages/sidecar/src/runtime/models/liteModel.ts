/**
 * Optional lite model for bounded auxiliary calls (session titles, memory extraction — callers truncate input to lite window). Compaction and dream stay on main model (input scales with its window).
 * Both failures non-fatal: unset/unresolvable liteModel falls back to main model, failed lite call retries once on main; never surface auxiliary failure as run failure.
 */

import { LITE_THINKING_LEVELS, type LiteThinkingLevel } from "@taco-ai/protocol";
import { readGlobalConfig } from "../../config/config.ts";
import { createLogger } from "../../lib/logger.ts";
import type {
    Api,
    ApiContext,
    ApiThinkingLevel,
    AssistantMessage,
    ClassifierApi,
    ClassifierModel,
    Model,
    Models,
    MutableModels,
} from "../pi/types.ts";
import { clampThinkingLevel, estimateApiContextTokens, normalizeContext } from "../pi/values.ts";
import { findModelById } from "./modelLookup.ts";

const log = createLogger("sidecar.liteModel");

/** Rough token estimate used by the callers' own truncation heuristic. */
const CHARS_PER_TOKEN = 4;
/** Leave room for the system prompt and the model's own reasoning. */
const PROMPT_OVERHEAD_CHARS = 2000;
// pi's simple-stream adapters subtract this margin before allocating output.
const CONTEXT_SAFETY_TOKENS = 4096;
const MIN_OUTPUT_TOKENS = 1024;

/**
 * Character budget of the serialized conversation each auxiliary caller
 * feeds in. A lite model whose declared window cannot hold the budget (plus
 * prompt overhead) is skipped for that scenario — the main model keeps it.
 */
export type LiteScenario = "title" | "memory" | "ambient" | "permission";

export const LITE_BUDGET_CHARS: Record<LiteScenario, number> = {
    title: 4000,
    memory: 8000,
    /** Roster + recent group messages for the ambient wake-up router. */
    ambient: 3000,
    /** Structured command-permission review prompt and context. */
    permission: 4000,
};

function parseModelRef(configured: string): { provider?: string; id: string } {
    const slash = configured.indexOf("/");
    return slash > 0
        ? { provider: configured.slice(0, slash), id: configured.slice(slash + 1) }
        : { id: configured };
}

function fitsScenarioBudget(contextWindow: number, scenario: LiteScenario): boolean {
    // The registry fills a default window for custom models, so every model
    // has a usable value. An explicitly small window disqualifies this scenario.
    const neededChars = LITE_BUDGET_CHARS[scenario] + PROMPT_OVERHEAD_CHARS;
    return contextWindow * CHARS_PER_TOKEN >= neededChars;
}

/**
 * Resolve an explicit `provider/id` or bare model id against the live catalog
 * when its context window can hold `scenario`. Returns `undefined` when unset,
 * unresolvable, or too small for the scenario budget.
 */
function resolveModelRef(
    models: MutableModels,
    configured: string | undefined,
    scenario: LiteScenario,
): Model<Api> | undefined {
    if (!configured) return undefined;

    const ref = parseModelRef(configured);
    const model = ref.provider
        ? models.getModel(ref.provider, ref.id)
        : findModelById(models, ref.id);
    if (!model || !fitsScenarioBudget(model.contextWindow, scenario)) return undefined;
    return model;
}

/**
 * Resolve an explicit `provider/id` or bare classifier model id against the
 * live catalog when its context window can hold `scenario`.
 */
export function resolveClassifierModelRef(
    models: MutableModels,
    configured: string | undefined,
    scenario: LiteScenario,
): ClassifierModel<ClassifierApi> | undefined {
    if (!configured) return undefined;

    const ref = parseModelRef(configured);
    const model = ref.provider
        ? models.getModelOfType("classifier", ref.provider, ref.id)
        : models.getModelsOfType("classifier").find((m) => m.id === ref.id);
    if (!model || !fitsScenarioBudget(model.contextWindow, scenario)) return undefined;
    return model;
}

/**
 * Resolve the configured lite model against the workspace's live catalog.
 * Called on every auxiliary request, not once at attach — a `settings.write`
 * change to `liteModel` or the provider catalog must reach an already-attached
 * session without a re-attach.
 *
 * `models` is the workspace's shared registry; a second model needs no new
 * process or registry. `undefined` means the caller should use its main model.
 */
export function resolveLiteModel(
    models: MutableModels,
    scenario: LiteScenario,
): Model<Api> | undefined {
    return resolveModelRef(models, readGlobalConfig().liteModel, scenario);
}

/**
 * resolveLiteThinkingLevel — reads configured lite thinking level each call (settings.write reaches attached session without re-attach). undefined = caller derives default (minimal for reasoning models, none otherwise).
 * Out-of-domain value ignored rather than thrown (stale hand-edited config must not break best-effort auxiliary calls).
 */
export function resolveLiteThinkingLevel(): LiteThinkingLevel | undefined {
    const configured = readGlobalConfig().liteThinkingLevel;
    if (!configured) return undefined;
    if (!(LITE_THINKING_LEVELS as readonly string[]).includes(configured)) {
        log.warn("ignoring out-of-range liteThinkingLevel", { configured });
        return undefined;
    }
    return configured;
}

/**
 * An explicit thinking level for a lite call.
 *
 * The wrapper is present whenever the user configured a level, so "off"
 * stays distinguishable from "not configured" (keep the auxiliary default).
 * `reasoning` is `undefined` for "off"; attempt() then checks the model's
 * capabilities, since some reasoning models cannot disable thinking.
 */
export interface LiteThinkingOverride {
    reasoning?: ApiThinkingLevel;
}

/**
 * Translate a configured level into the request-level value pi expects.
 *
 * pi's request `reasoning` option has no "off" — omitting it asks the adapter
 * to disable thinking when supported. Model capability checks happen in
 * attempt() before this request-level encoding reaches the adapter.
 */
export function liteThinkingToRequest(
    level: LiteThinkingLevel | undefined,
): ApiThinkingLevel | undefined {
    return level === "off" ? undefined : level;
}

type SimpleArgs = Parameters<Models["completeSimple"]>;
type SimpleOptions = NonNullable<SimpleArgs[2]>;

/**
 * completeSimpleWithLiteFallback — runs auxiliary completion on lite model, falls back to main model on lite failure/unaccepted response. getLite thunk reads config at call time; optionsFor re-derives per-model options (thinking level differs reasoning vs non).
 * Thinking override passed ONLY on lite branch (never leaks to main fallback's auxiliary default); returns undefined on total failure (callers treat missing response as no title/facts).
 */
export async function completeSimpleWithLiteFallback(
    models: Models,
    getLite: () => Model<Api> | undefined,
    main: Model<Api>,
    context: ApiContext,
    optionsFor: (model: Model<Api>, thinking?: LiteThinkingOverride) => SimpleOptions,
    acceptsResponse: (response: AssistantMessage) => boolean = hasTextResponse,
): Promise<AssistantMessage | undefined> {
    const lite = getLite();
    if (!lite || !fitsLiteWindow(lite, context)) {
        log.info("auxiliary call on the session model", {
            model: `${main.provider}/${main.id}`,
            reason: lite ? "window too small" : "no lite model configured",
        });
        return await attempt(models, main, context, optionsFor(main), acceptsResponse);
    }

    const configured = resolveLiteThinkingLevel();
    // Absent override = keep the model's default; present = the user chose.
    const thinking =
        configured === undefined ? undefined : { reasoning: liteThinkingToRequest(configured) };
    const result = await attempt(
        models,
        lite,
        context,
        optionsFor(lite, thinking),
        acceptsResponse,
    );
    if (result) {
        log.info("auxiliary call on the lite model", {
            model: `${lite.provider}/${lite.id}`,
            thinking: configured ?? "default",
        });
        return result;
    }

    log.warn("lite model call failed; retrying on the session model", {
        lite: `${lite.provider}/${lite.id}`,
    });
    return await attempt(models, main, context, optionsFor(main), acceptsResponse);
}

function fitsLiteWindow(model: Model<Api>, context: ApiContext): boolean {
    const inputTokens = estimateApiContextTokens(normalizeContext(context)).tokens;
    const outputTokens = Math.min(model.maxTokens, MIN_OUTPUT_TOKENS * (model.reasoning ? 2 : 1));
    return inputTokens + CONTEXT_SAFETY_TOKENS + outputTokens <= model.contextWindow;
}

function hasTextResponse(response: AssistantMessage): boolean {
    return response.content.some(
        (block) =>
            block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0,
    );
}

/** Failed streams can retain partial text; never treat it as a completed answer. */
async function attempt(
    models: Models,
    model: Model<Api>,
    context: ApiContext,
    options: SimpleOptions,
    acceptsResponse: (response: AssistantMessage) => boolean,
): Promise<AssistantMessage | undefined> {
    try {
        // Anthropic's simple adapter does not clamp levels. Normalize here
        // for every provider, including defaults and main-model fallbacks.
        // A model with off:null needs its lowest supported level instead of
        // a disable request; a non-reasoning model always resolves to off.
        const level = clampThinkingLevel(model, options.reasoning ?? "off");
        const res = await models.completeSimple(model, context, {
            ...options,
            reasoning: level === "off" ? undefined : level,
        });
        if (res.stopReason === "error" || res.stopReason === "aborted") {
            log.warn("auxiliary completion failed:", {
                model: `${model.provider}/${model.id}`,
                stopReason: res.stopReason,
                error: res.errorMessage,
            });
            return undefined;
        }
        return acceptsResponse(res) ? res : undefined;
    } catch (err) {
        log.warn("auxiliary completion failed:", {
            model: `${model.provider}/${model.id}`,
            error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
    }
}
