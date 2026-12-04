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
    type GlobalConfigPatch,
    type InstructionsConfig,
    LITE_THINKING_LEVELS,
    type LiteThinkingLevel,
    MCP_TRANSPORT_KINDS,
    type McpServerConfig,
    type McpTransportKind,
    THINKING_LEVELS as PROTOCOL_THINKING_LEVELS,
    type TacoGlobalConfigShape,
} from "@taco-ai/protocol";
import type { ChannelConfig } from "../channels/registry.ts";
import { createLogger } from "../lib/logger.ts";
import { validatePermissionRule } from "../permissions/shellRuleMatching.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";
import { extensionSkillPath } from "../runtime/runtimeResources.ts";
import { ConfigStore } from "./configStore.ts";
import { DEFAULT_PRODUCT_NAME, validateProductName } from "./productIdentity.ts";
import { tacoHome } from "./tacoHome.ts";
import type { SkillDirInput } from "./workspaceConfigSources.ts";

const configStore = new ConfigStore();
const log = createLogger("config");

/** Longest accepted custom User-Agent — real UAs are far shorter. */
const USER_AGENT_MAX_LENGTH = 256;

export { tacoHome };

function validateRetentionDays(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new Error("artifactRetentionDays must be a positive integer");
    }
    return value;
}

export interface ResolvedCompaction {
    enabled: boolean;
    threshold: number;
}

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

/** pi thinkingLevel value domain whitelist — superset (including `max`) reserved for future-compat. */
export const THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set(PROTOCOL_THINKING_LEVELS);

function isThinkingLevel(v: unknown): v is ThinkingLevel {
    return typeof v === "string" && (THINKING_LEVELS as Set<string>).has(v);
}

/** Validate and normalise the thinkingLevel field; `undefined` / `null` treated as "unset" → undefined; invalid values throw Error. */
function validateThinkingLevel(value: unknown, source: string): ThinkingLevel | undefined {
    if (value === undefined || value === null) return undefined;
    if (!isThinkingLevel(value)) {
        throw new Error(`invalid thinkingLevel from ${source}: ${JSON.stringify(value)}`);
    }
    return value;
}

/** Value domain for the lite model's thinking level — a low subset of THINKING_LEVELS. */
const LITE_THINKING_LEVEL_SET: ReadonlySet<string> = new Set(LITE_THINKING_LEVELS);

/** Validate and normalise the liteThinkingLevel field; invalid values throw Error. */
function validateLiteThinkingLevel(value: unknown, source: string): LiteThinkingLevel | undefined {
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
function validateUserAgent(value: unknown, source: string): string | undefined {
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
 * leaves absent from `patch` are preserved (so `{ files: { claudeMd: false } }`
 * flips only claudeMd, leaving agentsMd / designMd untouched). The result is
 * re-validated so a partial patch can never produce a malformed record.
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
    // files / filesOverride are deep-merged so a partial patch (e.g. only
    // `{ files: { claudeMd: false } }`) flips only the named leaf. Skip the
    // key entirely when neither side has it — matches the "absent = use
    // default" convention the resolver relies on.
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

/** Global config path: $TACO_HOME/taco.json — internal to the config module only */
function tacoGlobalConfigPath(): string {
    return resolvePath(tacoHome(), "taco.json");
}

/**
 * Resolve extension-declared skill directories (`BuiltinManifest.skillDirs`,
 * each a path relative to `resourceRoot()`) into scan inputs, for appending
 * after the workspace skill directories.
 *
 * Appended last so a user skill of the same name still wins, and tagged
 * `source: "builtin"`: they ship with taco, are never watched for hot reload,
 * and land in the skills.list "builtin" bucket. Only enabled extensions
 * declare them — a disabled extension's directories are never collected, so
 * its bundled skills disappear with it while a user's own copy is untouched.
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
 *
 * Any relative path is resolved to absolute to prevent downstream absolute-path assumptions from breaking.
 */
export function defaultSessionsRoot(override?: string): string {
    if (override) return resolveAbsolute(override);
    if (process.env.TACO_SESSIONS_ROOT) return resolveAbsolute(process.env.TACO_SESSIONS_ROOT);
    return resolvePath(tacoHome(), "sessions");
}

function loadGlobalConfig(): TacoGlobalConfigShape {
    return configStore.read(tacoGlobalConfigPath());
}

/**
 * Resolve the product name: explicit startup parameter > global config > default.
 *
 * The startup parameter is validated strictly — a bad value must not reach the
 * prompt. The value read from disk is validated leniently: a hand-edited
 * `taco.json` falls back to the default with a warning instead of keeping the
 * sidecar from starting.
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
 *
 * Note: ANTHROPIC_API_KEY / OPENAI_API_KEY are read directly from env by pi-ai and
 * normally bypass resolveConfig. However, so that `injectApiKeysToEnv` can inject keys
 * from taco.json when they are not in env, we still preserve the top-level /
 * `apiKeys.*` paths.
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
        // CLI overrides win over taco.json for the whole `instructions` block —
        // a partial CLI patch means "replace the user's config entirely". This
        // matches how `systemPrompt` is handled above (whole-block override)
        // and keeps the resolution model simple: one source-of-truth path, not
        // a per-key merge that could surprise users by silently flipping one
        // file's enable state under their feet.
        instructions: cliOverrides.instructions ?? global.instructions,
        apiKeys: {
            ...global.apiKeys,
            anthropic:
                cliOverrides.anthropicApiKey ??
                global.apiKeys?.anthropic ??
                global.anthropicApiKey ??
                "",
            openai:
                cliOverrides.openaiApiKey ?? global.apiKeys?.openai ?? global.openaiApiKey ?? "",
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

/**
 * Validate providerExtraModels. Whole-object replace semantics (same as
 * customProviders). Keys must NOT use the `custom:` prefix — custom providers
 * carry their models in `customProviders[].models`; this map is for built-in
 * providers only. Empty entry arrays are rejected (an empty list would shadow
 * nothing but suggests a broken write).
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
 * (built-in ids only, non-empty arrays) but the values are plain id strings:
 * removals name an existing static entry, they don't carry model metadata.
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
 * handler) turns the error into an invalid_value RPC response. Returns the
 * value as-is after validation (no normalization); `source` is only used in
 * error messages. Servers with `enabled: false` are still validated (config
 * is kept, only the runtime skips them).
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
                `invalid mcpServers from ${source}: transport must be "stdio" or "http" (${e.id})`,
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
                    `invalid mcpServers from ${source}: http server needs a non-empty url (${e.id})`,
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

/** Read the current mcpServers array; empty when unset. */
export function readMcpServers(): McpServerConfig[] {
    return readGlobalConfig().mcpServers ?? [];
}

/**
 * Validate and normalize the `commandPermissions` field.
 *  - null/undefined returns the default { mode: "ask", allow: [], deny: [] }
 *  - non-object / array throws (caller surfaces as invalid_value)
 *  - mode must be "ask" or "auto"; any other value (including "bypass")
 *    coerces to "ask" rather than throwing
 *  - allow/deny (and legacy rules when allow is absent) are strings; object-shaped
 *    rules ({ kind, command }) are rejected with an error so the loader fails loud
 *    rather than silently dropping rules the user expected to apply.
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
    const usingLegacyRules = obj.allow === undefined && obj.rules !== undefined;
    if (usingLegacyRules) {
        log.warn(
            `commandPermissions.rules in ${source} is deprecated; rename to commandPermissions.allow`,
        );
    }
    const allow = readRules(usingLegacyRules ? "rules" : "allow");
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
    return {
        mode,
        allow: Array.from(new Set(allow)),
        deny: Array.from(new Set(deny)),
        ...(allowedDirectories
            ? { allowedDirectories: Array.from(new Set(allowedDirectories)) }
            : {}),
    };
}

/**
 * Merge a patch into the on-disk taco.json using an atomic write (tmp file + rename).
 * Field whitelist + value-range validation prevents RPC clients from corrupting global config.
 *
 * Returns the latest view after writing (equivalent to `readGlobalConfig()`).
 *
 * `undefined` / `null` on known scalar fields means "clear" (set to `undefined`);
 * the `apiKeys` field uses shallow merge (only the provided keys are overwritten).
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

    // A `null` clear arrives from the wire (see `GlobalConfigPatch`); the stored
    // shape only ever holds `undefined`, so normalize before assigning or the
    // cleared field would serialize as `null` back out to every reader.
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
    if ("commandPermissionsEdit" in patch) {
        if ("commandPermissions" in patch)
            throw new Error("Cannot replace and edit command permissions together");
        const edit = patch.commandPermissionsEdit;
        if (!edit || typeof edit !== "object" || Array.isArray(edit))
            throw new Error("Invalid command permission edit");
        if (edit.mode !== undefined && edit.mode !== "ask" && edit.mode !== "auto")
            throw new Error("Invalid command permission mode");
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
            },
            "patch",
        );
    }
    if ("anthropicApiKey" in patch) next.anthropicApiKey = cleared(patch.anthropicApiKey);
    if ("openaiApiKey" in patch) next.openaiApiKey = cleared(patch.openaiApiKey);
    if ("thinkingLevel" in patch) {
        if (patch.thinkingLevel === undefined || patch.thinkingLevel === null) {
            next.thinkingLevel = undefined;
        } else {
            next.thinkingLevel = validateThinkingLevel(patch.thinkingLevel, "patch");
        }
    }
    if (patch.apiKeys) {
        next.apiKeys = { ...(current.apiKeys ?? {}), ...patch.apiKeys };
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
        // Whole-array replace (no merge). Validation failure throws → falls back to unwritten.
        next.customProviders = validateCustomProviders(patch.customProviders, "patch");
    }
    if ("providerExtraModels" in patch) {
        // Whole-object replace. Validation failure throws → falls back to unwritten.
        next.providerExtraModels = validateProviderExtraModels(patch.providerExtraModels, "patch");
    }
    if ("providerHiddenModels" in patch) {
        // Whole-object replace. Validation failure throws → falls back to unwritten.
        next.providerHiddenModels = validateProviderHiddenModels(
            patch.providerHiddenModels,
            "patch",
        );
    }
    if ("mcpServers" in patch) {
        // Whole-array replace. Validation failure throws → falls back to unwritten.
        next.mcpServers = validateMcpServers(patch.mcpServers, "patch");
    }
    if ("compaction" in patch) {
        // Shallow merge — validates the merged shape (disk + patch) as a whole; failure throws → falls back to unwritten.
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
            // Validate the merged result via validateCompactionConfig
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
    // `undefined` means "not mentioned" (keep the saved value); `null` and a
    // blank string clear the override, and the stored shape keeps only a
    // validated name — "unset" is the single representation of "default".
    if (patch.productName !== undefined) {
        next.productName = validateProductName(patch.productName, "patch");
    }
    if ("instructions" in patch) {
        // Nested merge — same semantics as `compaction` above. Per-file
        // switches and override paths are deep-merged so a partial patch
        // (e.g. only `{ files: { claudeMd: false } }`) flips only the named
        // leaves. Explicit `undefined` clears the whole block.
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
    // Note: debugMode / theme and other client-only fields are not in TacoGlobalConfigShape,
    // so a patch with them is rejected at the TypeScript layer — no need to filter here,
    // avoiding a residual runtime slot for "client fields".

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
