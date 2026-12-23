/**
 * configGet / configPatch — DEFERRED tools (loaded on demand via addTools so schema/description cost no per-request tools JSON tokens; most sessions never edit global config).
 * configGet via settings.get masks secrets (API keys, MCP env/headers, channel creds). configPatch via config.patch which approves BEFORE writing in handler (approval in handler, not tool, avoids gap where change disables approvals).
 * Local MAIN session only (not IM third-party chat or unwatched subagent) — enforced in tool (clear reason to model) AND handler.
 */

import type {
    CommandPermissionDenialReason,
    GlobalConfigPatch,
    TacoGlobalConfigView,
} from "@taco-ai/protocol";
import {
    asToolCallId,
    COMPACTION_THRESHOLD_MAX,
    COMPACTION_THRESHOLD_MIN,
    RPC,
    THINKING_LEVELS,
} from "@taco-ai/protocol";
import type { Static } from "typebox";
import { Type } from "typebox";
import { PRODUCT_NAME_EDIT_GUIDANCE } from "../config/productIdentity.ts";
import { denialGuidance } from "../permissions/denialGuidance.ts";
import type { TacoToolContext } from "./context.ts";
import { textResult } from "./defineTool.ts";
import type { TacoTool } from "./index.ts";

const configGetSchema = Type.Object({});

const configPatchSchema = Type.Object({
    patch: Type.Object(
        {
            defaultModel: Type.Optional(Type.String()),
            defaultProvider: Type.Optional(Type.String()),
            thinkingLevel: Type.Optional(Type.Enum(THINKING_LEVELS)),
            systemPrompt: Type.Optional(Type.String()),
            compaction: Type.Optional(
                Type.Object({
                    enabled: Type.Optional(Type.Boolean()),
                    threshold: Type.Optional(
                        Type.Number({
                            minimum: COMPACTION_THRESHOLD_MIN,
                            maximum: COMPACTION_THRESHOLD_MAX,
                        }),
                    ),
                }),
            ),
            instructions: Type.Optional(
                Type.Object({
                    enabled: Type.Optional(Type.Boolean()),
                    files: Type.Optional(
                        Type.Object({
                            claudeMd: Type.Optional(Type.Boolean()),
                            agentsMd: Type.Optional(Type.Boolean()),
                            designMd: Type.Optional(Type.Boolean()),
                        }),
                    ),
                    inheritToSubagents: Type.Optional(Type.Boolean()),
                }),
            ),
            commandPermissions: Type.Optional(
                Type.Object(
                    {
                        mode: Type.Optional(
                            Type.Union([Type.Literal("ask"), Type.Literal("auto")]),
                        ),
                        allow: Type.Optional(Type.Array(Type.String())),
                        deny: Type.Optional(Type.Array(Type.String())),
                    },
                    { additionalProperties: false },
                ),
            ),
        },
        {
            description:
                "Config fields to change. Only the fields you list are touched; " +
                "everything else keeps its current value, including omitted command permission " +
                "fields. Explicit allow/deny arrays REPLACE the stored list; [] clears it. " +
                "Omitted arrays stay unchanged. Any other field is refused — API keys, " +
                "providers, MCP servers, channels and the outbound User-Agent are entered in " +
                'Authorized directories, `sandbox`, `commandPermissions.mode: "full"`, and ' +
                "`commandPermissions.decisionModel` cannot be changed here (desktop settings only).",
        },
    ),
});

type ConfigGetToolInput = Static<typeof configGetSchema>;
type ConfigPatchToolInput = Static<typeof configPatchSchema>;

/**
 * WRITABLE_FIELDS — whitelist of config fields model may write: excludes secrets/masked collections (keys, provider defs, MCP servers, channels — whole-array replace could drop unseen secrets) and desktop-only commandPermissions.mode 'full' / decisionModel (self-escalation review).
 * Boundary lives in tool, not config.patch handler, because desktop writes these via settings.write where user typed secret without prompt.
 */
const WRITABLE_FIELDS = [
    "defaultModel",
    "defaultProvider",
    "thinkingLevel",
    "systemPrompt",
    "compaction",
    "instructions",
    "commandPermissions",
] as const;

/** The config fields a patch touches — shown on the approval prompt. */
export function patchFields(patch: GlobalConfigPatch): string[] {
    return Object.keys(patch).filter((key) => patch[key as keyof GlobalConfigPatch] !== undefined);
}

/**
 * Render the masked config for the model.
 *
 * The MCP server list and the channel list are dropped: the tool refuses to
 * change them (their env/headers/credentials are masked, so a partial
 * write would wipe secrets it never saw), and they only add noise.
 */
function summarizeConfig(view: TacoGlobalConfigView): string {
    const { mcpServers: _mcpServers, channels: _channels, ...rest } = view;
    return JSON.stringify(rest, null, 2);
}

/**
 * True when this session may use the config tools.
 *
 * IM conversations are driven by a third party, and a subagent runs without
 * the user watching. Neither may rewrite the global config.
 */
function configToolsAllowed(ctx: TacoToolContext): boolean {
    return ctx.sessionKind === "main" && !ctx.isIm;
}

const REFUSAL =
    "The config tools are not available in this session. They change global " +
    "application settings, which only a local desktop session may do.";

/**
 * Note appended to a config read: the saved product name is not the identity
 * the running assistant uses. Without it the model reads the value as the
 * current name and tells the user the wrong thing.
 */
const PRODUCT_NAME_RESTART_NOTE =
    "`productName` (when set) is the saved product identity. The running assistant keeps the " +
    "name it started with, so a change takes effect after the sidecar restarts.";

function createConfigGet(): TacoTool {
    return {
        name: "configGet",
        label: "configGet",
        description:
            "Read the global application configuration (default model, thinking level, system " +
            "prompt, command permissions). Secrets are masked and cannot be read back in " +
            "full. Use this before changing a setting, to see its current value.",
        parameters: configGetSchema,
        executionMode: "sequential",
        taco: {
            promptSummary:
                "Read the current global application configuration. Secrets come back masked, " +
                "so a stored key can only be confirmed as present, never shown.",
            mutates: false,
        },
        async execute(
            _toolCallId: string,
            _params: ConfigGetToolInput,
            _onUpdate: unknown,
            ctx: TacoToolContext,
        ): Promise<{ content: { type: "text"; text: string }[]; details: unknown }> {
            if (!configToolsAllowed(ctx)) throw new Error(REFUSAL);
            if (!ctx.call) {
                throw new Error("configGet: no self-RPC dispatcher in this workspace");
            }
            const result = await ctx.call(RPC.settingsGet, ctx.workspace, undefined);
            return textResult(
                `${summarizeConfig(result.global)}\n\n${PRODUCT_NAME_RESTART_NOTE}`,
                result.global,
            );
        },
    };
}

/**
 * The guidance for a change that was not approved.
 *
 * Shared with every other tool that goes through the permission broker (see
 * `permissions/denialGuidance.ts`). The wording names the routes to the
 * same outcome, because a model otherwise reads a denial as "use a different
 * tool" and goes and edits `taco.json` by hand — or splits the change
 * across two patches so each looks smaller than the one that was refused.
 */
function denialText(reason: CommandPermissionDenialReason | undefined): string {
    return denialGuidance(reason, {
        action: "the configuration change",
        alternativeRoutes:
            "editing taco.json directly, or splitting the change into smaller patches so each " +
            "looks less consequential",
    });
}

function createConfigPatch(): TacoTool {
    return {
        name: "configPatch",
        label: "configPatch",
        description:
            "Change the global application configuration. The user is asked to approve each " +
            "change before it is written. Only the model, system prompt, thinking level, " +
            "compaction, instructions and command permissions can be set here — API keys, " +
            "providers, MCP servers, channels and the outbound User-Agent are entered in the " +
            "desktop settings pane. " +
            PRODUCT_NAME_EDIT_GUIDANCE,
        parameters: configPatchSchema,
        executionMode: "sequential",
        taco: {
            promptSummary:
                "Change global application settings (default model, thinking level, system " +
                "prompt, command permissions). Each change is approved by the user first.",
            mutates: true,
        },
        async execute(
            toolCallId: string,
            params: ConfigPatchToolInput,
            _onUpdate: unknown,
            ctx: TacoToolContext,
        ): Promise<{
            content: { type: "text"; text: string }[];
            details: unknown;
            isError?: boolean;
        }> {
            if (!configToolsAllowed(ctx)) throw new Error(REFUSAL);
            if (!ctx.call) {
                throw new Error("configPatch: no self-RPC dispatcher in this workspace");
            }
            const patch = params.patch as GlobalConfigPatch;
            if (patch.commandPermissions) {
                for (const field of Object.keys(patch.commandPermissions)) {
                    if (field !== "mode" && field !== "allow" && field !== "deny") {
                        throw new Error(
                            `configPatch: unsupported commandPermissions field: ${field}`,
                        );
                    }
                }
            }
            // The outbound User-Agent is an identity setting: a model that
            // rewrites it changes how every provider request identifies
            // itself. The user sets it in the desktop settings pane.
            if ("userAgent" in patch) {
                throw new Error(
                    "configPatch: userAgent is not settable here — it changes the identity " +
                        "every provider request presents. Ask the user to set it in the " +
                        "desktop settings pane (Providers & Models → Request identity).",
                );
            }
            if ("productName" in patch) {
                throw new Error(
                    "configPatch: productName is not settable here — it renames the assistant " +
                        `in standard-engine prompts. ${PRODUCT_NAME_EDIT_GUIDANCE}`,
                );
            }
            if ("sandbox" in patch) {
                throw new Error(
                    "configPatch: sandbox is not settable here — OS command sandboxing can only be " +
                        "changed in the desktop settings pane (Permissions → Command sandbox).",
                );
            }
            // The patch schema keeps unknown properties (the RPC envelope is
            // deliberately open), so the writable set is enforced here rather
            // than by the schema.
            for (const field of Object.keys(patch)) {
                if (!(WRITABLE_FIELDS as readonly string[]).includes(field)) {
                    throw new Error(
                        `configPatch: "${field}" is not settable here. This tool writes only ` +
                            `${WRITABLE_FIELDS.join(", ")}. API keys, providers, MCP servers and ` +
                            "channels are entered in the desktop settings pane, where the secret " +
                            "is never echoed back.",
                    );
                }
            }
            const result = await ctx.call(RPC.configPatch, ctx.workspace, {
                workspace: ctx.workspace,
                sessionId: ctx.sessionId,
                toolCallId: asToolCallId(toolCallId),
                patch,
            });
            if (!result.approved) {
                return {
                    content: [{ type: "text", text: denialText(result.denialReason) }],
                    details: result,
                    // Marked as an error so the model treats it as a failed
                    // action, not a normal return it can build on.
                    isError: true,
                };
            }
            return textResult(
                `Configuration updated.\n\n${summarizeConfig(result.global ?? {})}` +
                    `\n\n${PRODUCT_NAME_RESTART_NOTE}`,
                result,
            );
        },
    };
}

/** The two config tools, in the order they are meant to be used. */
export function createConfigTools(): { configGet: TacoTool; configPatch: TacoTool } {
    return { configGet: createConfigGet(), configPatch: createConfigPatch() };
}
