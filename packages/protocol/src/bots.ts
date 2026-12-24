/**
 * First-class bot domain types and `bot://` virtual workspace routing helpers.
 */

import type { ImFsToolsVerdict, ImRoute } from "./channels.js";
import { asWorkspaceId, type SessionId, type WorkspaceId } from "./frames.js";
import type { ThinkingLevel } from "./messages.js";
import type { ParamsOf } from "./rpcContract/types.js";
import type {
    BotChannelOutboundMode,
    BotLiveState,
    BotStatusOrigin,
    BotUnattendedPolicy,
    botChannelsDeleteBindingSchema,
    botChannelsListBindingsSchema,
    botChannelsSetBindingSchema,
    botsCreateSchema,
    botsDeleteSchema,
    botsGetSchema,
    botsListSchema,
    botsOnboardSchema,
    botsUpdateSchema,
} from "./schemas/bots.js";

export {
    BOT_AVATAR_PREFIX,
    BOT_CHANNEL_OUTBOUND_MODES,
    BOT_LIVE_STATES,
    BOT_STATUS_ORIGINS,
    BOT_UNATTENDED_POLICIES,
    type BotChannelOutboundMode,
    type BotLiveState,
    type BotStatusOrigin,
    type BotUnattendedPolicy,
} from "./schemas/bots.js";

/** Prefix marking a first-class bot workspace key (`bot://<botId>`). */
export const BOT_CWD_PREFIX = "bot://";

/** Reserved id for the global singleton Master Bot. */
export const MASTER_BOT_ID = "master";

const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Validate whether a string is a canonical bot id (safe as directory and URL segment). */
export function isValidBotId(botId: string): boolean {
    return BOT_ID_PATTERN.test(botId);
}

/** Build a canonical `bot://<botId>` virtual workspace key. */
export function makeBotCwd(botId: string): WorkspaceId {
    if (!isValidBotId(botId)) {
        throw new Error(`makeBotCwd: invalid botId "${botId}"`);
    }
    return asWorkspaceId(`${BOT_CWD_PREFIX}${botId}`);
}

/** Parse a `bot://<botId>` workspace key; returns undefined for non-bot or malformed keys. */
export function parseBotCwd(cwd: string): { readonly botId: string } | undefined {
    if (!cwd.startsWith(BOT_CWD_PREFIX)) return undefined;
    const botId = cwd.slice(BOT_CWD_PREFIX.length);
    if (!isValidBotId(botId)) return undefined;
    return { botId };
}

/** True when a workspace key uses the `bot://` scheme (valid or not). */
export function isBotCwd(cwd: string): boolean {
    return cwd.startsWith(BOT_CWD_PREFIX);
}

const BOT_AVATAR_MORPH_PATTERN = /^morph:([a-z][a-z0-9-]{0,23}):([a-z][a-z0-9-]{0,23})$/;
const BOT_AVATAR_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i;
const BOT_AVATAR_MAX_LENGTH = 262_144;

/** Parsed procedural avatar identity (`morph:<shape>:<color>`). */
export interface BotAvatarSpec {
    readonly shape: string;
    readonly color: string;
}

/** Parse a `morph:<shape>:<color>` avatar string; returns undefined for images, legacy values, or invalid strings. */
export function parseBotAvatar(value: string): BotAvatarSpec | undefined {
    const match = BOT_AVATAR_MORPH_PATTERN.exec(value);
    if (!match) return undefined;
    const shape = match[1];
    const color = match[2];
    if (!shape || !color) return undefined;
    return { shape, color };
}

/** Validate a `BotProfile.avatar` string for persistence (procedural identity or raster data URL). */
export function isValidBotAvatar(value: string): boolean {
    if (value.length === 0) return true;
    if (value.length > BOT_AVATAR_MAX_LENGTH) return false;
    if (parseBotAvatar(value) !== undefined) return true;
    return BOT_AVATAR_DATA_URL_PATTERN.test(value);
}

/** Outbound IM channel permission policy for a bot (defaults to `"deny"`). */
export interface BotChannelOutboundPolicy {
    readonly mode: BotChannelOutboundMode;
    /** Whole IM channel ids this bot is permitted to message when `mode === "allowlist"`. */
    readonly allowedChannels?: readonly string[];
    /** Specific `(channelId, peerId, chatId)` routes this bot is permitted to message. */
    readonly allowedRoutes?: readonly ImRoute[];
}

/** Enforced tool-access policy persisted in `bot.json`. */
export interface BotToolsPolicy {
    readonly fsTools: ImFsToolsVerdict;
    readonly shell: "allow" | "deny";
    readonly subagents: "allow" | "deny";
    /** Policy for non-desktop-DM triggers (default `"read-only"`). */
    readonly unattendedPolicy?: BotUnattendedPolicy;
    /** Outbound IM channel sending policy (default `{ mode: "deny" }`). */
    readonly channels?: BotChannelOutboundPolicy;
}

/** Default capabilities for a newly created non-master bot. */
export const DEFAULT_BOT_TOOLS_POLICY = {
    fsTools: "allow",
    shell: "allow",
    subagents: "allow",
    unattendedPolicy: "read-only",
} satisfies BotToolsPolicy;

/** Optional per-bot model override; absent inherits the global default. */
export interface BotModelOverride {
    readonly provider: string;
    readonly modelId: string;
}

/** Structured identity and enforced runtime configuration persisted in `$TACO_HOME/bots/<botId>/bot.json`. */
export interface BotProfile {
    readonly id: string;
    readonly name: string;
    readonly handle: string;
    /** True for the global singleton Master Bot (auto-created, cannot be deleted). */
    readonly isMaster?: boolean;
    readonly avatar?: string;
    readonly description: string;
    readonly model?: BotModelOverride;
    readonly thinkingLevel?: ThinkingLevel;
    readonly toolsPolicy: BotToolsPolicy;
    readonly inheritGlobalInstructions: boolean;
    readonly inheritGlobalMemory: boolean;
    readonly defaultDmSessionId?: SessionId;
    /** Dedicated session id for asynchronous bot-to-bot direct messages (`botSendMessage`), isolated from user DM. */
    readonly peerDmSessionId?: SessionId;
    /** Epoch ms when the bot completed its first-use proactive onboarding turn. */
    readonly onboardedAt?: number;
    readonly archived: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export type BotsListParams = ParamsOf<typeof botsListSchema>;
export interface BotsListResult {
    readonly bots: BotProfile[];
    /** Current non-idle live states keyed by botId, used to hydrate clients on connect or workspace switch. */
    readonly liveStates?: Readonly<Record<string, BotLiveState>>;
    /**
     * Non-persisted content activity timestamp (epoch ms) for each bot's
     * verified `defaultDmSessionId`, computed read-only without instantiating
     * dormant bot runtimes. Omitted for bots with no verified main DM session.
     */
    readonly dmActivityByBotId?: Readonly<Record<string, number>>;
}

export type BotsGetParams = ParamsOf<typeof botsGetSchema>;
export interface BotsGetResult {
    readonly bot: BotProfile;
    readonly agentsMd: string;
}

export type BotsCreateParams = ParamsOf<typeof botsCreateSchema>;
export interface BotsCreateResult {
    readonly bot: BotProfile;
    readonly agentsMd: string;
}

export type BotsUpdateParams = ParamsOf<typeof botsUpdateSchema>;
export interface BotsUpdateResult {
    readonly bot: BotProfile;
    readonly agentsMd: string;
}

export type BotsDeleteParams = ParamsOf<typeof botsDeleteSchema>;
export interface BotsDeleteResult {
    readonly botId: string;
    readonly deleted: boolean;
    readonly purged: boolean;
}

/** Assessed self-completeness tier driving a bot's first-use proactive message. */
export type BotReadinessLevel = "master" | "complete" | "partial" | "minimal";

export type BotsOnboardParams = ParamsOf<typeof botsOnboardSchema>;
export interface BotsOnboardResult {
    readonly botId: string;
    readonly sessionId: SessionId;
    readonly started: boolean;
    readonly alreadyOnboarded: boolean;
    readonly readiness: BotReadinessLevel;
}

/** `bots.updated` push payload — emitted after create / update / delete. */
export interface BotsUpdatedParams {
    readonly reason: "created" | "updated" | "deleted";
    readonly botId: string;
}

/** `bots.status` push payload — emitted when a bot's process-wide aggregate live state changes. */
export interface BotStatusParams {
    readonly botId: string;
    readonly state: BotLiveState;
    readonly origin?: BotStatusOrigin;
    readonly error?: string;
}

/** Destination for an inbound IM channel → bot/group binding. */
export type BotChannelBindingTarget =
    | { readonly kind: "bot"; readonly botId: string }
    | { readonly kind: "group"; readonly groupId: string };

/** Persisted inbound routing binding from an external IM channel (or specific chat) to a bot or group. */
export interface BotChannelBinding {
    readonly id: string;
    readonly channelId: string;
    /** Absent means channel-wide default binding; present scopes to one external chat. */
    readonly chatId?: string;
    readonly target: BotChannelBindingTarget;
    readonly enabled: boolean;
    /** Optional peerId allowlist; when non-empty, only listed external peers can trigger this binding. */
    readonly allowedPeerIds?: readonly string[];
    /** Must be true to allow a channel-wide (no chatId) binding to match external group chats. */
    readonly allowGroupChats?: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export type BotChannelsListBindingsParams = ParamsOf<typeof botChannelsListBindingsSchema>;
export interface BotChannelsListBindingsResult {
    readonly bindings: BotChannelBinding[];
}

export type BotChannelsSetBindingParams = ParamsOf<typeof botChannelsSetBindingSchema>;
export interface BotChannelsSetBindingResult {
    readonly binding: BotChannelBinding;
}

export type BotChannelsDeleteBindingParams = ParamsOf<typeof botChannelsDeleteBindingSchema>;
export interface BotChannelsDeleteBindingResult {
    readonly bindingId: string;
    readonly deleted: boolean;
}

/** `botChannels.updated` push payload — emitted after binding create/update/delete. */
export interface BotChannelBindingsUpdatedParams {
    readonly reason: "updated" | "deleted";
    readonly bindingId: string;
}
