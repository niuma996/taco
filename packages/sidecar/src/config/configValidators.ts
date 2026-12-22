/** Pure validators and patch mergers for Taco global configuration fields. */

import { isAbsolute } from "node:path";
import {
    type AnthropicCompatibility,
    COMMAND_PERMISSION_MODES,
    COMPACTION_THRESHOLD_MAX,
    COMPACTION_THRESHOLD_MIN,
    type CommandPermissionConfig,
    type CommandPermissionMode,
    type CommandPermissionRule,
    type CompactionConfig,
    CUSTOM_PROVIDER_APIS,
    CUSTOM_PROVIDER_PREFIX,
    type CustomModelEntry,
    type CustomProviderApi,
    type CustomProviderConfig,
    DEFAULT_COMPACTION_ENABLED,
    DEFAULT_COMPACTION_THRESHOLD,
    type InstructionsConfig,
    LITE_THINKING_LEVELS,
    type LiteThinkingLevel,
    MCP_TRANSPORT_KINDS,
    type McpServerConfig,
    type McpTransportKind,
    THINKING_LEVELS as PROTOCOL_THINKING_LEVELS,
    type SandboxConfig,
    type SandboxNetworkMode,
} from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { validatePermissionRule } from "../permissions/shellRuleMatching.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";

const log = createLogger("config");

/** Longest accepted custom User-Agent — real UAs are far shorter. */
const USER_AGENT_MAX_LENGTH = 256;

const loggedWarnings = new Set<string>();

function warnOnce(key: string, message: string): void {
    if (loggedWarnings.has(key)) return;
    loggedWarnings.add(key);
    log.warn(message);
}

export interface ResolvedCompaction {
    enabled: boolean;
    threshold: number;
}

export function validateRetentionDays(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new Error("artifactRetentionDays must be a positive integer");
    }
    return value;
}

/** pi thinkingLevel value domain whitelist — superset (including `max`) reserved for future-compat. */
export const THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set(PROTOCOL_THINKING_LEVELS);

function isThinkingLevel(v: unknown): v is ThinkingLevel {
    return typeof v === "string" && (THINKING_LEVELS as Set<string>).has(v);
}

/** Validate and normalise the thinkingLevel field; `undefined` / `null` treated as "unset" → undefined; invalid values throw Error. */
export function validateThinkingLevel(value: unknown, source: string): ThinkingLevel | undefined {
    if (value === undefined || value === null) return undefined;
    if (!isThinkingLevel(value)) {
        throw new Error(`invalid thinkingLevel from ${source}: ${JSON.stringify(value)}`);
    }
    return value;
}

/** Value domain for the lite model's thinking level — a low subset of THINKING_LEVELS. */
const LITE_THINKING_LEVEL_SET: ReadonlySet<string> = new Set(LITE_THINKING_LEVELS);

/** Validate and normalise the liteThinkingLevel field; invalid values throw Error. */
export function validateLiteThinkingLevel(
    value: unknown,
    source: string,
): LiteThinkingLevel | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || !LITE_THINKING_LEVEL_SET.has(value)) {
        throw new Error(`invalid liteThinkingLevel from ${source}: ${JSON.stringify(value)}`);
    }
    return value as LiteThinkingLevel;
}

/**
 * Validate and normalise the `userAgent` field.
 *
 * The value goes straight into an HTTP header, so it must not be able to
 * inject one: only visible ASCII (0x20–0x7E) is allowed, which excludes
 * CR/LF and every control character. An empty or whitespace-only value
 * means "unset" — the caller then keeps the default identity.
 */
export function validateUserAgent(value: unknown, source: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
        throw new Error(`invalid userAgent from ${source}: expected string, got ${typeof value}`);
    }
    const trimmed = value.trim();
    if (trimmed === "") return undefined;
    if (trimmed.length > USER_AGENT_MAX_LENGTH) {
        throw new Error(
            `invalid userAgent from ${source}: longer than ${USER_AGENT_MAX_LENGTH} characters`,
        );
    }
    // Control characters (CR/LF included) are exactly what this rejects.
    if (/[^\x20-\x7E]/.test(trimmed)) {
        throw new Error(`invalid userAgent from ${source}: only printable ASCII is allowed`);
    }
    return trimmed;
}

/**
 * Validate and normalise the `compaction` field:
 *   - `undefined` / `null` → "unset" → undefined
 *   - Must be a non-array object
 *   - `enabled` if present must be a boolean
 *   - `threshold` if present must be a finite number in [0.1, 0.95]
 *   - Invalid values throw Error
 */
export function validateCompactionConfig(
    value: unknown,
    source: string,
): ResolvedCompaction | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid compaction from ${source}: expected object, got ${typeof value}`);
    }
    const obj = value as Record<string, unknown>;
    const enabled = obj.enabled;
    if (enabled !== undefined && typeof enabled !== "boolean") {
        throw new Error(`invalid compaction.enabled from ${source}: expected boolean`);
    }
    const thresholdRaw = obj.threshold;
    let threshold = DEFAULT_COMPACTION_THRESHOLD;
    if (thresholdRaw !== undefined) {
        if (typeof thresholdRaw !== "number" || !Number.isFinite(thresholdRaw)) {
            throw new Error(`invalid compaction.threshold from ${source}: expected finite number`);
        }
        if (thresholdRaw < COMPACTION_THRESHOLD_MIN || thresholdRaw > COMPACTION_THRESHOLD_MAX) {
            throw new Error(
                `invalid compaction.threshold from ${source}: must be in [${COMPACTION_THRESHOLD_MIN}, ${COMPACTION_THRESHOLD_MAX}], got ${thresholdRaw}`,
            );
        }
        threshold = thresholdRaw;
    }
    return {
        enabled: enabled ?? DEFAULT_COMPACTION_ENABLED,
        threshold,
    };
}

/**
 * In whitelist-writes scenarios, merge a loose `CompactionConfig` patch into an existing `ResolvedCompaction`.
 * Unlike `validateCompactionConfig` (which validates the whole object at once), this is a
 * shallow-merge path: existing → patch field-level overrides → per-field validation → new ResolvedCompaction.
 */
export function mergeCompactionPatch(
    current: ResolvedCompaction,
    patch: Partial<CompactionConfig> | undefined,
    source: string,
): ResolvedCompaction {
    if (!patch || typeof patch !== "object") return current;
    const obj = patch as Record<string, unknown>;
    let enabled = current.enabled;
    let threshold = current.threshold;
    if ("enabled" in obj && obj.enabled !== undefined) {
        if (typeof obj.enabled !== "boolean") {
            throw new Error(`invalid compaction.enabled from ${source}: expected boolean`);
        }
        enabled = obj.enabled;
    }
    if ("threshold" in obj && obj.threshold !== undefined) {
        const v = obj.threshold;
        if (typeof v !== "number" || !Number.isFinite(v)) {
            throw new Error(`invalid compaction.threshold from ${source}: expected finite number`);
        }
        if (v < COMPACTION_THRESHOLD_MIN || v > COMPACTION_THRESHOLD_MAX) {
            throw new Error(
                `invalid compaction.threshold from ${source}: must be in [${COMPACTION_THRESHOLD_MIN}, ${COMPACTION_THRESHOLD_MAX}]`,
            );
        }
        threshold = v;
    }
    return { enabled, threshold };
}

/**
 * Validate an `InstructionsConfig` patch (partial, from settings.write or
 * taco.json). All fields optional — the resolver (`resolveInstructions`)
 * fills defaults. Throws on any malformed leaf so a bad patch fails the
 * whole write before anything lands on disk.
 */
export function validateInstructionsConfig(
    value: unknown,
    source: string,
): Partial<InstructionsConfig> | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(
            `invalid instructions from ${source}: expected object, got ${typeof value}`,
        );
    }
    const obj = value as Record<string, unknown>;
    if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
        throw new Error(`invalid instructions.enabled from ${source}: expected boolean`);
    }
    if (obj.inheritToSubagents !== undefined && typeof obj.inheritToSubagents !== "boolean") {
        throw new Error(`invalid instructions.inheritToSubagents from ${source}: expected boolean`);
    }
    const boolKeys = ["claudeMd", "agentsMd", "designMd"] as const;
    if (obj.files !== undefined) {
        if (typeof obj.files !== "object" || Array.isArray(obj.files) || obj.files === null) {
            throw new Error(`invalid instructions.files from ${source}: expected object`);
        }
        for (const k of boolKeys) {
            const v = (obj.files as Record<string, unknown>)[k];
            if (v !== undefined && typeof v !== "boolean") {
                throw new Error(`invalid instructions.files.${k} from ${source}: expected boolean`);
            }
        }
    }
    if (obj.filesOverride !== undefined) {
        if (
            typeof obj.filesOverride !== "object" ||
            Array.isArray(obj.filesOverride) ||
            obj.filesOverride === null
        ) {
            throw new Error(`invalid instructions.filesOverride from ${source}: expected object`);
        }
        for (const k of boolKeys) {
            const v = (obj.filesOverride as Record<string, unknown>)[k];
            if (v !== undefined && typeof v !== "string") {
                throw new Error(
                    `invalid instructions.filesOverride.${k} from ${source}: expected string (absolute path)`,
                );
            }
        }
    }
    return obj as Partial<InstructionsConfig>;
}

/**
 * Nested-merge an `InstructionsConfig` patch onto the current value. Per-field
 * override semantics: any leaf present in `patch` replaces the current leaf;
 * leaves absent from `patch` are preserved. The result is re-validated so a
 * partial patch can never produce a malformed record.
 */
export function mergeInstructionsPatch(
    current: InstructionsConfig | undefined,
    patch: Partial<InstructionsConfig> | undefined,
    source: string,
): InstructionsConfig | undefined {
    if (!patch || typeof patch !== "object") return current;
    const validated = validateInstructionsConfig(patch, source);
    if (!validated) return current;
    const base = current ?? {};
    const merged: InstructionsConfig = {};
    if (validated.enabled !== undefined) merged.enabled = validated.enabled;
    else if (base.enabled !== undefined) merged.enabled = base.enabled;
    if (base.files !== undefined || validated.files !== undefined) {
        merged.files = { ...(base.files ?? {}), ...(validated.files ?? {}) };
    }
    if (base.filesOverride !== undefined || validated.filesOverride !== undefined) {
        merged.filesOverride = {
            ...(base.filesOverride ?? {}),
            ...(validated.filesOverride ?? {}),
        };
    }
    if (validated.inheritToSubagents !== undefined) {
        merged.inheritToSubagents = validated.inheritToSubagents;
    } else if (base.inheritToSubagents !== undefined) {
        merged.inheritToSubagents = base.inheritToSubagents;
    }
    return merged;
}

/**
 * Validate customProviders. Any invalid entry throws — the caller (settings.write
 * handler) turns the error into an invalid_value RPC response. Returns the
 * value as-is after validation (no normalisation); `source` is only used in error messages.
 */
export function validateCustomProviders(
    value: unknown,
    source: string,
): CustomProviderConfig[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
        throw new Error(`invalid customProviders from ${source}: must be an array`);
    }
    const seen = new Set<string>();
    const out: CustomProviderConfig[] = [];
    for (const raw of value) {
        if (!raw || typeof raw !== "object") {
            throw new Error(`invalid customProviders from ${source}: entry must be an object`);
        }
        const e = raw as Partial<CustomProviderConfig>;
        if (typeof e.id !== "string" || !e.id.startsWith(CUSTOM_PROVIDER_PREFIX)) {
            throw new Error(
                `invalid customProviders from ${source}: id must start with "${CUSTOM_PROVIDER_PREFIX}"`,
            );
        }
        if (seen.has(e.id)) {
            throw new Error(`invalid customProviders from ${source}: duplicate id ${e.id}`);
        }
        seen.add(e.id);
        if (typeof e.name !== "string" || e.name.trim() === "") {
            throw new Error(
                `invalid customProviders from ${source}: name must be a non-empty string (${e.id})`,
            );
        }
        if (
            typeof e.api !== "string" ||
            !CUSTOM_PROVIDER_APIS.includes(e.api as CustomProviderApi)
        ) {
            throw new Error(
                `invalid customProviders from ${source}: api must be one of ${CUSTOM_PROVIDER_APIS.join(" / ")} (${e.id})`,
            );
        }
        if (typeof e.baseUrl !== "string" || e.baseUrl.trim() === "") {
            throw new Error(
                `invalid customProviders from ${source}: baseUrl must be a non-empty string (${e.id})`,
            );
        }
        if (!Array.isArray(e.models) || e.models.length === 0) {
            throw new Error(
                `invalid customProviders from ${source}: models must be a non-empty array (${e.id})`,
            );
        }
        const models: CustomModelEntry[] = [];
        for (const m of e.models) {
            if (!m || typeof m !== "object" || typeof (m as CustomModelEntry).id !== "string") {
                throw new Error(
                    `invalid customProviders from ${source}: each model needs a string id (${e.id})`,
                );
            }
            requireModelInput(m as CustomModelEntry, source, "customProviders", e.id);
            requireModelTokenBudgets(m as CustomModelEntry, source, "customProviders", e.id);
            const model = sanitizeModelCompatibility(
                m as CustomModelEntry,
                source,
                "customProviders",
                e.id,
            );
            models.push(model);
        }
        out.push({
            id: e.id,
            name: e.name,
            api: e.api as CustomProviderApi,
            baseUrl: e.baseUrl,
            ...(e.anthropicCompatibility === undefined
                ? {}
                : {
                      anthropicCompatibility: requireAnthropicCompatibility(
                          e.anthropicCompatibility,
                          source,
                          "customProviders",
                          e.id,
                      ),
                  }),
            models,
        });
    }
    return out;
}

const ANTHROPIC_COMPATIBILITY_FLAGS = [
    "forceAdaptiveThinking",
    "allowEmptySignature",
    "supportsThinkingOff",
] as const;

function requireAnthropicCompatibility(
    value: unknown,
    source: string,
    field: string,
    owner: string,
): AnthropicCompatibility {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(
            `invalid ${field} from ${source}: anthropicCompatibility of ${owner} must be an object`,
        );
    }
    const raw = value as Record<string, unknown>;
    const out: AnthropicCompatibility = {};
    for (const flag of ANTHROPIC_COMPATIBILITY_FLAGS) {
        if (raw[flag] === undefined) continue;
        if (typeof raw[flag] !== "boolean") {
            throw new Error(
                `invalid ${field} from ${source}: anthropicCompatibility.${flag} of ${owner} must be a boolean`,
            );
        }
        out[flag] = raw[flag];
    }
    return out;
}

function sanitizeModelCompatibility(
    entry: CustomModelEntry,
    source: string,
    field: string,
    owner: string,
): CustomModelEntry {
    if (entry.anthropicCompatibility === undefined) return entry;
    return {
        ...entry,
        anthropicCompatibility: requireAnthropicCompatibility(
            entry.anthropicCompatibility,
            source,
            field,
            `${owner}/${entry.id}`,
        ),
    };
}

/** `input`, when set, must be a non-empty list of the kinds pi knows. An empty list is not "unset". */
function requireModelInput(
    entry: CustomModelEntry,
    source: string,
    field: string,
    owner: string,
): void {
    const input: unknown = entry.input;
    if (input === undefined) return;
    if (
        !Array.isArray(input) ||
        input.length === 0 ||
        !input.every((k) => k === "text" || k === "image")
    ) {
        throw new Error(
            `invalid ${field} from ${source}: input of ${entry.id} must be a non-empty array of "text" / "image" (${owner})`,
        );
    }
}

function requirePositiveIntField(
    value: unknown,
    fieldName: string,
    entryId: string,
    source: string,
    section: string,
    owner: string,
): void {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new Error(
            `invalid ${section} from ${source}: ${fieldName} of ${entryId} must be a positive integer (${owner})`,
        );
    }
}

function requireModelTokenBudgets(
    entry: CustomModelEntry,
    source: string,
    section: string,
    owner: string,
): void {
    requirePositiveIntField(entry.contextWindow, "contextWindow", entry.id, source, section, owner);
    requirePositiveIntField(entry.maxTokens, "maxTokens", entry.id, source, section, owner);
}

/**
 * Validate providerExtraModels. Whole-object replace semantics (same as
 * customProviders). Keys must NOT use the `custom:` prefix — custom providers
 * carry their models in `customProviders[].models`; this map is for built-in
 * providers only. Empty entry arrays are rejected.
 */
export function validateProviderExtraModels(
    value: unknown,
    source: string,
): Record<string, CustomModelEntry[]> | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid providerExtraModels from ${source}: must be an object`);
    }
    const out: Record<string, CustomModelEntry[]> = {};
    for (const [providerId, rawList] of Object.entries(value as Record<string, unknown>)) {
        if (providerId.startsWith(CUSTOM_PROVIDER_PREFIX)) {
            throw new Error(
                `invalid providerExtraModels from ${source}: "${providerId}" is a custom provider — use customProviders[].models`,
            );
        }
        if (!Array.isArray(rawList) || rawList.length === 0) {
            throw new Error(
                `invalid providerExtraModels from ${source}: "${providerId}" must map to a non-empty array`,
            );
        }
        const models: CustomModelEntry[] = [];
        const seen = new Set<string>();
        for (const m of rawList) {
            if (!m || typeof m !== "object" || typeof (m as CustomModelEntry).id !== "string") {
                throw new Error(
                    `invalid providerExtraModels from ${source}: each model needs a string id (${providerId})`,
                );
            }
            const entry = m as CustomModelEntry;
            requireModelInput(entry, source, "providerExtraModels", providerId);
            requireModelTokenBudgets(entry, source, "providerExtraModels", providerId);
            const model = sanitizeModelCompatibility(
                entry,
                source,
                "providerExtraModels",
                providerId,
            );
            if (seen.has(entry.id)) {
                throw new Error(
                    `invalid providerExtraModels from ${source}: duplicate model id ${entry.id} (${providerId})`,
                );
            }
            seen.add(entry.id);
            models.push(model);
        }
        out[providerId] = models;
    }
    return out;
}

/**
 * Validate providerHiddenModels. Same shape rules as providerExtraModels
 * (built-in ids only, non-empty arrays) but the values are plain id strings.
 */
export function validateProviderHiddenModels(
    value: unknown,
    source: string,
): Record<string, string[]> | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid providerHiddenModels from ${source}: must be an object`);
    }
    const out: Record<string, string[]> = {};
    for (const [providerId, rawList] of Object.entries(value as Record<string, unknown>)) {
        if (providerId.startsWith(CUSTOM_PROVIDER_PREFIX)) {
            throw new Error(
                `invalid providerHiddenModels from ${source}: "${providerId}" is a custom provider — edit customProviders[].models instead`,
            );
        }
        if (!Array.isArray(rawList) || rawList.length === 0) {
            throw new Error(
                `invalid providerHiddenModels from ${source}: "${providerId}" must map to a non-empty array`,
            );
        }
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const raw of rawList) {
            if (typeof raw !== "string" || raw.trim() === "") {
                throw new Error(
                    `invalid providerHiddenModels from ${source}: each entry must be a non-empty model id (${providerId})`,
                );
            }
            if (seen.has(raw)) {
                throw new Error(
                    `invalid providerHiddenModels from ${source}: duplicate model id ${raw} (${providerId})`,
                );
            }
            seen.add(raw);
            ids.push(raw);
        }
        out[providerId] = ids;
    }
    return out;
}

const MCP_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/**
 * Validates mcpServers. Any invalid entry throws — the caller (settings.write
 * handler) turns the error into an invalid_value RPC response.
 */
export function validateMcpServers(value: unknown, source: string): McpServerConfig[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
        throw new Error(`invalid mcpServers from ${source}: must be an array`);
    }
    const seen = new Set<string>();
    const out: McpServerConfig[] = [];
    for (const raw of value) {
        if (!raw || typeof raw !== "object") {
            throw new Error(`invalid mcpServers from ${source}: entry must be an object`);
        }
        const e = raw as Partial<McpServerConfig>;
        if (typeof e.id !== "string" || !MCP_ID_PATTERN.test(e.id)) {
            throw new Error(`invalid mcpServers from ${source}: id must match ^[a-zA-Z0-9_-]+$`);
        }
        if (seen.has(e.id)) {
            throw new Error(`invalid mcpServers from ${source}: duplicate id ${e.id}`);
        }
        seen.add(e.id);
        if (
            typeof e.transport !== "string" ||
            !MCP_TRANSPORT_KINDS.includes(e.transport as McpTransportKind)
        ) {
            throw new Error(
                `invalid mcpServers from ${source}: transport must be "stdio", "http", or "sse" (${e.id})`,
            );
        }
        if (e.transport === "stdio") {
            if (typeof e.command !== "string" || e.command.trim() === "") {
                throw new Error(
                    `invalid mcpServers from ${source}: stdio server needs a non-empty command (${e.id})`,
                );
            }
        } else {
            if (typeof e.url !== "string" || e.url.trim() === "") {
                throw new Error(
                    `invalid mcpServers from ${source}: ${e.transport} server needs a non-empty url (${e.id})`,
                );
            }
            try {
                new URL(e.url);
            } catch {
                throw new Error(
                    `invalid mcpServers from ${source}: url must be a valid URL (${e.id})`,
                );
            }
        }
        if (
            e.timeoutMs !== undefined &&
            (typeof e.timeoutMs !== "number" || !Number.isFinite(e.timeoutMs) || e.timeoutMs <= 0)
        ) {
            throw new Error(
                `invalid mcpServers from ${source}: timeoutMs must be a positive number (${e.id})`,
            );
        }
        if (
            e.alwaysLoaded !== undefined &&
            (!Array.isArray(e.alwaysLoaded) ||
                e.alwaysLoaded.some((n) => typeof n !== "string" || n.trim() === ""))
        ) {
            throw new Error(
                `invalid mcpServers from ${source}: alwaysLoaded must be a non-empty-string array (${e.id})`,
            );
        }
        out.push({
            id: e.id,
            transport: e.transport,
            ...(e.enabled !== undefined ? { enabled: e.enabled } : {}),
            ...(e.command !== undefined ? { command: e.command } : {}),
            ...(e.args !== undefined ? { args: e.args } : {}),
            ...(e.env !== undefined ? { env: e.env } : {}),
            ...(e.cwd !== undefined ? { cwd: e.cwd } : {}),
            ...(e.url !== undefined ? { url: e.url } : {}),
            ...(e.headers !== undefined ? { headers: e.headers } : {}),
            ...(e.timeoutMs !== undefined ? { timeoutMs: e.timeoutMs } : {}),
            ...(e.alwaysLoaded !== undefined ? { alwaysLoaded: e.alwaysLoaded } : {}),
        });
    }
    return out;
}

/**
 * Validate and normalize the `commandPermissions` field.
 *  - null/undefined returns the default { mode: "ask", allow: [], deny: [] }
 *  - non-object / array throws (caller surfaces as invalid_value)
 *  - mode must be "ask", "auto", or "full"; any other value coerces to "ask"
 *  - allow/deny are strings; object-shaped rules are rejected
 *  - decisionModel is an optional non-empty model string
 *  - a legacy `rules` field is ignored and warned once
 */
export function validateCommandPermissions(
    value: unknown,
    source: string,
): CommandPermissionConfig {
    if (value === undefined || value === null) return { mode: "ask", allow: [], deny: [] };
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid commandPermissions from ${source}: expected object`);
    }
    const obj = value as Record<string, unknown>;
    const rawMode = obj.mode;
    const mode: CommandPermissionMode =
        typeof rawMode === "string" &&
        COMMAND_PERMISSION_MODES.has(rawMode as CommandPermissionMode)
            ? (rawMode as CommandPermissionMode)
            : "ask";
    function readRules(field: string): CommandPermissionRule[] {
        const out: CommandPermissionRule[] = [];
        const rawRules = obj[field];
        if (rawRules === undefined) return out;
        if (!Array.isArray(rawRules)) {
            throw new Error(`invalid commandPermissions from ${source}: ${field} must be an array`);
        }
        for (const [i, raw] of rawRules.entries()) {
            if (typeof raw !== "string") {
                throw new Error(
                    `invalid commandPermissions from ${source}: ${field}[${i}] must be a string pattern ` +
                        "(legacy { kind, command } shape is no longer supported)",
                );
            }
            const result = validatePermissionRule(raw, { allowShellWrapper: field === "deny" });
            if (result.valid) out.push(result.canonical);
        }
        return out;
    }
    if (obj.rules !== undefined) {
        warnOnce(
            `command-permissions-rules:${source}`,
            `commandPermissions.rules in ${source} is ignored; rename to commandPermissions.allow`,
        );
    }
    const allow = readRules("allow");
    const deny = readRules("deny");
    let allowedDirectories: string[] | undefined;
    if (obj.allowedDirectories !== undefined) {
        if (!Array.isArray(obj.allowedDirectories)) {
            throw new Error(
                `invalid commandPermissions from ${source}: allowedDirectories must be an array`,
            );
        }
        allowedDirectories = [];
        for (const [i, directory] of obj.allowedDirectories.entries()) {
            if (
                typeof directory !== "string" ||
                !isAbsolute(directory.trim()) ||
                directory.includes("\0")
            ) {
                throw new Error(
                    `invalid commandPermissions from ${source}: allowedDirectories[${i}] must be an absolute path`,
                );
            }
            allowedDirectories.push(directory.trim());
        }
    }
    let decisionModel: string | undefined;
    if (obj.decisionModel !== undefined && obj.decisionModel !== null) {
        if (typeof obj.decisionModel !== "string") {
            throw new Error(
                `invalid commandPermissions from ${source}: decisionModel must be a string`,
            );
        }
        const trimmed = obj.decisionModel.trim();
        if (trimmed) decisionModel = trimmed;
    }
    return {
        mode,
        allow: Array.from(new Set(allow)),
        deny: Array.from(new Set(deny)),
        ...(allowedDirectories
            ? { allowedDirectories: Array.from(new Set(allowedDirectories)) }
            : {}),
        ...(decisionModel ? { decisionModel } : {}),
    };
}

/** Validate and normalize the `sandbox` field; undefined or null leaves it unset (defaults apply). */
export function validateSandboxConfig(value: unknown, source: string): SandboxConfig | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`invalid sandbox from ${source}: expected object`);
    }
    const obj = value as Record<string, unknown>;
    const out: SandboxConfig = {};
    if (obj.enabled !== undefined) {
        if (typeof obj.enabled !== "boolean") {
            throw new Error(`invalid sandbox from ${source}: enabled must be a boolean`);
        }
        out.enabled = obj.enabled;
    }
    if (obj.network !== undefined) {
        if (obj.network !== "allow" && obj.network !== "deny") {
            throw new Error(`invalid sandbox from ${source}: network must be "allow" or "deny"`);
        }
        out.network = obj.network;
    }
    if (obj.allowToolchainCaches !== undefined) {
        if (typeof obj.allowToolchainCaches !== "boolean") {
            throw new Error(
                `invalid sandbox from ${source}: allowToolchainCaches must be a boolean`,
            );
        }
        out.allowToolchainCaches = obj.allowToolchainCaches;
    }
    return out;
}

/** OS command sandboxing defaults to enabled unless explicitly set to `false`. */
export function isSandboxEnabled(config: SandboxConfig | undefined): boolean {
    return config?.enabled !== false;
}

/** Outbound network access inside the OS sandbox defaults to `"allow"`. */
export function getSandboxNetworkMode(config: SandboxConfig | undefined): SandboxNetworkMode {
    return config?.network === "deny" ? "deny" : "allow";
}

/** Writable local toolchain cache directories default to allowed unless explicitly `false`. */
export function isToolchainCachesAllowed(config: SandboxConfig | undefined): boolean {
    return config?.allowToolchainCaches !== false;
}
