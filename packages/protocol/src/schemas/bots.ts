/**
 * bots.* RPC param schemas — TypeBox validators consumed by `registerMethod`
 * in `packages/sidecar/src/server/handlers/bots.ts`.
 */
import { Type } from "typebox";
import type { ImFsToolsVerdict, ImRoute } from "../channels.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../messages.js";
import { sessionIdSchema } from "./fields.js";

/** Unattended approval policy applied to non-interactive bot turns (groups, scheduled jobs, delegations). */
export const BOT_UNATTENDED_POLICIES = ["read-only", "queue-approval", "allow-scoped"] as const;
export type BotUnattendedPolicy = (typeof BOT_UNATTENDED_POLICIES)[number];

/** Outbound IM channel access policy for a bot (defaults to `"deny"`). */
export const BOT_CHANNEL_OUTBOUND_MODES = ["deny", "allowlist"] as const;
export type BotChannelOutboundMode = (typeof BOT_CHANNEL_OUTBOUND_MODES)[number];

/** Live runtime activity states reported per bot and per group member. */
export const BOT_LIVE_STATES = ["thinking", "speaking", "idle", "error"] as const;
export type BotLiveState = (typeof BOT_LIVE_STATES)[number];

/** Surface that originated a bot's live activity transition. */
export const BOT_STATUS_ORIGINS = [
    "desktop-dm",
    "bot-group",
    "scheduled-job",
    "delegation",
    "im-bridge",
    "peer-dm",
    "onboarding",
] as const;
export type BotStatusOrigin = (typeof BOT_STATUS_ORIGINS)[number];

/** Prefix identifying a procedural avatar identity (`morph:<shape>:<color>`). */
export const BOT_AVATAR_PREFIX = "morph:";

/**
 * Wire validator for `BotProfile.avatar`. Accepts procedural `morph:<shape>:<color>`
 * identities, raster `data:image/*` uploads (rejecting SVG), legacy short icon/emoji
 * strings (<= 8 chars, preserved so editing existing bots without changing their
 * avatar never fails), and empty string to clear.
 */
const botAvatarSchema = Type.Union([
    Type.String({ maxLength: 8 }),
    Type.String({
        maxLength: 64,
        pattern: "^morph:[a-z][a-z0-9-]{0,23}:[a-z][a-z0-9-]{0,23}$",
    }),
    Type.String({
        maxLength: 262_144,
        pattern: "^data:image/(png|jpeg|jpg|webp|gif);base64,",
    }),
]);

const botIdSchema = Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const botHandleSchema = Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" });
const channelIdSchema = Type.String({ minLength: 1 });

const toolVerdictSchema = Type.Union([Type.Literal("deny"), Type.Literal("allow")]);
const fsToolsVerdictSchema = Type.Unsafe<ImFsToolsVerdict>(
    Type.Union([Type.Literal("deny"), Type.Literal("read-only"), Type.Literal("allow")]),
);
const unattendedPolicySchema = Type.Unsafe<BotUnattendedPolicy>(
    Type.Union(BOT_UNATTENDED_POLICIES.map((policy) => Type.Literal(policy))),
);
const channelOutboundModeSchema = Type.Unsafe<BotChannelOutboundMode>(
    Type.Union(BOT_CHANNEL_OUTBOUND_MODES.map((mode) => Type.Literal(mode))),
);
const imRouteSchema = Type.Object({
    channelId: channelIdSchema,
    peerId: Type.String({ minLength: 1 }),
    chatId: Type.String({ minLength: 1 }),
});
export const botChannelOutboundPolicySchema = Type.Object({
    mode: channelOutboundModeSchema,
    allowedChannels: Type.Optional(
        Type.Unsafe<readonly string[]>(Type.Array(channelIdSchema, { maxItems: 64 })),
    ),
    allowedRoutes: Type.Optional(
        Type.Unsafe<readonly ImRoute[]>(Type.Array(imRouteSchema, { maxItems: 200 })),
    ),
});
const thinkingLevelSchema = Type.Unsafe<ThinkingLevel>(
    Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level))),
);

export const botModelOverrideSchema = Type.Object({
    provider: Type.String({ minLength: 1 }),
    modelId: Type.String({ minLength: 1 }),
});

export const botToolsPolicyPatchSchema = Type.Object({
    fsTools: Type.Optional(fsToolsVerdictSchema),
    shell: Type.Optional(toolVerdictSchema),
    subagents: Type.Optional(toolVerdictSchema),
    unattendedPolicy: Type.Optional(unattendedPolicySchema),
    channels: Type.Optional(botChannelOutboundPolicySchema),
});

export const botsListSchema = Type.Union([
    Type.Object({
        includeArchived: Type.Optional(Type.Boolean()),
    }),
    Type.Undefined(),
]);

export const botsGetSchema = Type.Object({
    botId: botIdSchema,
});

export const botsCreateSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    templateId: Type.Optional(Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" })),
    skipDefaultJobs: Type.Optional(Type.Boolean()),
    handle: Type.Optional(botHandleSchema),
    avatar: Type.Optional(botAvatarSchema),
    description: Type.Optional(Type.String()),
    agentsMd: Type.Optional(Type.String()),
    model: Type.Optional(botModelOverrideSchema),
    thinkingLevel: Type.Optional(thinkingLevelSchema),
    toolsPolicy: Type.Optional(botToolsPolicyPatchSchema),
    inheritGlobalInstructions: Type.Optional(Type.Boolean()),
    inheritGlobalMemory: Type.Optional(Type.Boolean()),
});

export const botsUpdateSchema = Type.Object({
    botId: botIdSchema,
    name: Type.Optional(Type.String({ minLength: 1 })),
    handle: Type.Optional(botHandleSchema),
    avatar: Type.Optional(Type.Union([botAvatarSchema, Type.Null()])),
    description: Type.Optional(Type.String()),
    agentsMd: Type.Optional(Type.String()),
    model: Type.Optional(Type.Union([botModelOverrideSchema, Type.Null()])),
    thinkingLevel: Type.Optional(Type.Union([thinkingLevelSchema, Type.Null()])),
    toolsPolicy: Type.Optional(botToolsPolicyPatchSchema),
    inheritGlobalInstructions: Type.Optional(Type.Boolean()),
    inheritGlobalMemory: Type.Optional(Type.Boolean()),
    defaultDmSessionId: Type.Optional(Type.Union([sessionIdSchema, Type.Null()])),
    peerDmSessionId: Type.Optional(Type.Union([sessionIdSchema, Type.Null()])),
    archived: Type.Optional(Type.Boolean()),
});

export const botsDeleteSchema = Type.Object({
    botId: botIdSchema,
    purge: Type.Optional(Type.Boolean()),
});

const localeSchema = Type.Union([Type.Literal("zh"), Type.Literal("en")]);

export const botsOnboardSchema = Type.Object({
    botId: botIdSchema,
    uiLocale: Type.Optional(localeSchema),
});

export const botChannelBindingTargetSchema = Type.Union([
    Type.Object({ kind: Type.Literal("bot"), botId: botIdSchema }),
    Type.Object({ kind: Type.Literal("group"), groupId: botIdSchema }),
]);

export const botChannelsListBindingsSchema = Type.Union([
    Type.Object({
        channelId: Type.Optional(channelIdSchema),
    }),
    Type.Undefined(),
]);

export const botChannelsSetBindingSchema = Type.Object({
    channelId: channelIdSchema,
    chatId: Type.Optional(Type.String({ minLength: 1 })),
    target: botChannelBindingTargetSchema,
    enabled: Type.Optional(Type.Boolean()),
    allowedPeerIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 200 })),
    allowGroupChats: Type.Optional(Type.Boolean()),
});

export const botChannelsDeleteBindingSchema = Type.Object({
    bindingId: Type.String({ minLength: 1 }),
});
