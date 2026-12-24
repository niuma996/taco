/**
 * providers.listModels — fetches remote model catalog for settings suggestions. Params: {baseUrl, api, apiKey} (custom form key never persisted/logged/echoed) or {providerId} (resolves baseUrl/api from registered provider and key from ProviderKeyStore so keys never cross wire).
 * Catalog discovery (OpenAI {baseUrl}/models Bearer, Anthropic {baseUrl}/v1/models x-api-key honoring trailing /v1, Gemini {baseUrl}/models x-goog-api-key); api selects auth/path and parser.
 */

import type {
    CustomProviderApi,
    ProviderListModelsParams,
    ProviderListModelsResult,
} from "@taco-ai/protocol";
import { CUSTOM_PROVIDER_APIS, ErrorCodes } from "@taco-ai/protocol";
import type { ProviderDiscoveryApi } from "../../runtime/models/modelRegistry.ts";
import { buildRequestHeaders } from "../../runtime/requestIdentity.ts";
import { type MethodCtx, RpcHandlerError, registerMethod } from "../methodRegistry.ts";

const HTTP_TIMEOUT_MS = 5_000;
/** Anthropic Messages version header required by api.anthropic.com/v1/models. */
const ANTHROPIC_VERSION = "2023-06-01";

export function registerProviderModelsHandlers(
    deps: { performModelsRequest?: typeof performModelsRequest } = {},
): void {
    const performRequest = deps.performModelsRequest ?? performModelsRequest;
    registerMethod(
        "providersListModels",
        false,
        async ({ server, params }): Promise<ProviderListModelsResult> => {
            const resolved = resolveEndpoint(server, params);
            if ("error" in resolved) {
                throw new RpcHandlerError(ErrorCodes.InvalidParams, resolved.error);
            }
            const { baseUrl, api, apiKey } = resolved;

            const url = buildModelsUrl(baseUrl, api);
            let response: Response;
            try {
                response = await performRequest(
                    url,
                    apiKey,
                    api,
                    AbortSignal.timeout(HTTP_TIMEOUT_MS),
                );
            } catch (e) {
                if (e instanceof TimeoutError) {
                    return { ok: false, reason: "timeout", message: "request timed out" };
                }
                return {
                    ok: false,
                    reason: "http-error",
                    message: e instanceof Error ? e.message : "network error",
                };
            }
            if (!response.ok) {
                return {
                    ok: false,
                    reason: "http-error",
                    message: `HTTP ${response.status}`,
                };
            }
            let body: unknown;
            try {
                body = await response.json();
            } catch {
                return { ok: false, reason: "invalid-response", message: "response is not JSON" };
            }
            const models = api === "gemini" ? extractGeminiModelIds(body) : extractModelIds(body);
            if (models === null) {
                return {
                    ok: false,
                    reason: "invalid-response",
                    message: "could not find a model id list in the response",
                };
            }
            return { ok: true, models };
        },
    );
}

type ResolvedEndpoint = { baseUrl: string; api: ProviderDiscoveryApi; apiKey: string };

/** Normalize the two param shapes into one endpoint triple, or an error message. */
function resolveEndpoint(
    server: MethodCtx<ProviderListModelsParams>["server"],
    params: ProviderListModelsParams,
): ResolvedEndpoint | { error: string } {
    if ("providerId" in params) {
        const { providerId } = params;
        if (typeof providerId !== "string" || providerId.trim() === "") {
            return { error: "providerId is required" };
        }
        const endpoint = server.getProviderEndpoint?.(providerId);
        if (!endpoint) {
            return { error: `unknown provider: ${providerId}` };
        }
        const apiKey = server.providerKeyStore.get(providerId);
        if (!apiKey) {
            return { error: `no API key configured for provider: ${providerId}` };
        }
        return { baseUrl: endpoint.baseUrl, api: endpoint.api, apiKey };
    }
    const { baseUrl, api, apiKey } = params;
    if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
        return { error: "baseUrl is required" };
    }
    if (!isApi(api)) {
        return { error: `unsupported api: ${String(api)}` };
    }
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
        return { error: "apiKey is required" };
    }
    return { baseUrl: baseUrl.trim(), api, apiKey: apiKey.trim() };
}

export async function performModelsRequest(
    url: string,
    apiKey: string,
    api: ProviderDiscoveryApi,
    signal: AbortSignal,
): Promise<Response> {
    const authHeaders: Record<string, string> =
        api === "anthropic"
            ? { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION }
            : api === "gemini"
              ? { "x-goog-api-key": apiKey }
              : { Authorization: `Bearer ${apiKey}` };
    try {
        return await fetch(url, {
            method: "GET",
            headers: {
                ...authHeaders,
                ...buildRequestHeaders(),
            },
            signal,
        });
    } catch (e) {
        if (e instanceof Error && e.name === "AbortError") {
            throw new TimeoutError();
        }
        throw e;
    }
}

export class TimeoutError extends Error {
    constructor() {
        super("request timed out");
        this.name = "TimeoutError";
    }
}

function isApi(value: unknown): value is CustomProviderApi {
    return typeof value === "string" && CUSTOM_PROVIDER_APIS.includes(value as CustomProviderApi);
}

/**
 * Concatenate baseUrl with the catalog path. Tolerates trailing slash on
 * baseUrl; does not validate the host (the caller decides what to send).
 * Anthropic's catalog lives at `/v1/models`; a baseUrl already ending in
 * `/v1` (e.g. an Anthropic-compatible gateway) only needs `/models`.
 */
function buildModelsUrl(baseUrl: string, api: ProviderDiscoveryApi): string {
    const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
    if (api === "gemini") {
        // Default page size can truncate the catalog; max page size is 1000.
        return `${trimmed}/models?pageSize=1000`;
    }
    if (api === "anthropic" && !trimmed.endsWith("/v1")) {
        return `${trimmed}/v1/models`;
    }
    return `${trimmed}/models`;
}

/**
 * Gemini ListModels returns `{ models: [{ name: "models/<id>", supportedGenerationMethods }] }`.
 * Strip the `models/` path prefix so ids match pi's catalog and drop entries
 * (embeddings, tts, etc.) that cannot run generateContent.
 */
function extractGeminiModelIds(body: unknown): string[] | null {
    if (!body || typeof body !== "object") return null;
    const list = (body as Record<string, unknown>).models;
    if (!Array.isArray(list)) return null;
    const out: string[] = [];
    for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        if (typeof e.name !== "string" || e.name === "") continue;
        if (
            Array.isArray(e.supportedGenerationMethods) &&
            !e.supportedGenerationMethods.includes("generateContent")
        ) {
            continue;
        }
        out.push(e.name.replace(/^models\//, ""));
    }
    return out;
}

/**
 * Parse the four OpenAI-compatible response shapes. Returns the id list, or
 * null if the body is unrecognized (caller maps that to invalid-response).
 * The `id` field is preferred; a non-empty `name` is accepted as a fallback
 * for shapes that omit `id`.
 */
export function extractModelIds(body: unknown): string[] | null {
    if (Array.isArray(body)) {
        return pluckIds(body) ?? null;
    }
    if (body && typeof body === "object") {
        const obj = body as Record<string, unknown>;
        if (Array.isArray(obj.data)) return pluckIds(obj.data) ?? null;
        if (Array.isArray(obj.models)) return pluckIds(obj.models) ?? null;
    }
    return null;
}

function pluckIds(arr: unknown[]): string[] | null {
    // Either `{id: "..."}` objects or plain string entries are accepted.
    const out: string[] = [];
    for (const entry of arr) {
        if (typeof entry === "string") {
            if (entry.length > 0) out.push(entry);
            continue;
        }
        if (entry && typeof entry === "object") {
            const e = entry as Record<string, unknown>;
            const id = e.id;
            if (typeof id === "string" && id.length > 0) {
                out.push(id);
                continue;
            }
            const name = e.name;
            if (typeof name === "string" && name.length > 0) {
                out.push(name);
            }
        }
    }
    // Empty list is a valid (if useless) success — leave the caller to decide.
    return out;
}
