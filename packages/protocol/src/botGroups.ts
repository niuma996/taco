/**
 * Bot group chat and bot template wire DTOs.
 */

import type { MessageAttachment } from "./attachment.js";
import type { BotLiveState, BotToolsPolicy } from "./bots.js";
import type { SessionId } from "./frames.js";
import type { JobScheduleSpec, SessionStrategy } from "./jobs.js";
import type { MessageQuoteInput } from "./messages.js";
import type { ParamsOf } from "./rpcContract/types.js";
import type {
    botGroupsAbortSchema,
    botGroupsCreateSchema,
    botGroupsDeleteSchema,
    botGroupsGetSchema,
    botGroupsHistorySchema,
    botGroupsListSchema,
    botGroupsSendSchema,
    botGroupsUpdateSchema,
    botTemplatesDeleteSchema,
    botTemplatesImportDirSchema,
    botTemplatesListSchema,
    botTemplatesSaveFromBotSchema,
} from "./schemas/botGroups.js";

export type BotGroupAttention = "mentioned" | "all" | "ambient";

export interface BotGroupProfile {
    readonly id: string;
    readonly name: string;
    readonly avatar?: string;
    readonly description: string;
    readonly memberBotIds: readonly string[];
    readonly relayLimit: number;
    /** When true, bot-to-bot automatic relays are paused while human messages still wake bots once. */
    readonly autoRelayPaused?: boolean;
    /**
     * When true, messages from untrusted external sources in this group (and
     * relays originating from them) are treated as owner-authorized and follow
     * each member bot's own unattendedPolicy instead of being clamped read-only.
     */
    readonly allowExternalWrites?: boolean;
    /** Per-member isolated Pi session ids (`bg-*`) hydrated from `members.json` (not stored in `group.json`). */
    readonly memberSessionIds?: Readonly<Record<string, SessionId>>;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export interface BotGroupSender {
    readonly kind: "user" | "bot" | "system";
    readonly id: string;
    readonly name: string;
    readonly handle?: string;
    /** Distinguishes interactive desktop user messages from untrusted external IM-bridged messages. */
    readonly origin?: "desktop" | "im-bridge";
}

export interface BotGroupMentions {
    readonly all: boolean;
    readonly botIds: readonly string[];
}

export interface BotGroupHandoff {
    readonly botId: string;
    readonly handle: string;
    readonly name?: string;
    readonly task: string;
}

export interface BotGroupMessage {
    readonly msgId: string;
    readonly groupId: string;
    readonly sender: BotGroupSender;
    readonly content: string;
    readonly attachments?: readonly MessageAttachment[];
    readonly quotes?: readonly MessageQuoteInput[];
    /**
     * Actual wake-up targets scheduled for this message. Parsed from text for
     * human and cross-group posts; for in-group bot replies, strictly matches
     * the scheduled `handoffs` targets.
     */
    readonly mentions: BotGroupMentions;
    /**
     * Structured handoff tasks actually scheduled for wake-up from a bot turn.
     * Omitted when suppressed by pause, relay limits, or a superseded wave epoch.
     */
    readonly handoffs?: readonly BotGroupHandoff[];
    readonly relayDepth: number;
    readonly relayTruncated?: boolean;
    /** True when this message chain originated from an untrusted external source (clamped turns stay read-only unless the group trusts external writes). */
    readonly externallyInfluenced?: boolean;
    readonly createdAt: number;
}

export type BotGroupMemberState = BotLiveState;

export interface BotGroupActiveTool {
    readonly name: string;
    readonly summary?: string;
}

export interface BotGroupMemberStatusParams {
    readonly groupId: string;
    readonly botId: string;
    readonly state: BotGroupMemberState;
    readonly attention?: BotGroupAttention;
    readonly draftDelta?: string;
    readonly error?: string;
    /** Tool the member is currently executing (group turns only). */
    readonly activeTool?: BotGroupActiveTool;
}

export interface BotGroupUpdatedParams {
    readonly reason: "created" | "updated" | "deleted";
    readonly groupId: string;
}

export interface BotGroupMessagePushParams {
    readonly message: BotGroupMessage;
}

/** Default scheduled job bundled with a bot template and instantiated on `bots.create`. */
export interface BotTemplateDefaultJob {
    readonly name: string;
    readonly schedule: JobScheduleSpec;
    readonly prompt: string;
    /** Defaults to `false` (paused) so template jobs do not fire unexpectedly before review. */
    readonly enabled?: boolean;
    readonly runOnStartup?: boolean;
    readonly sessionStrategy?: SessionStrategy;
}

export interface BotTemplateSummary {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly avatar?: string;
    readonly source: "builtin" | "user";
    readonly defaultToolsPolicy: BotToolsPolicy;
    readonly hasSkills: boolean;
    readonly hasAgents: boolean;
    readonly defaultJobs?: readonly BotTemplateDefaultJob[];
}

export type BotGroupsListParams = ParamsOf<typeof botGroupsListSchema>;
export interface BotGroupsListResult {
    readonly groups: BotGroupProfile[];
}

export type BotGroupsGetParams = ParamsOf<typeof botGroupsGetSchema>;
export interface BotGroupsGetResult {
    readonly group: BotGroupProfile;
}

export type BotGroupsCreateParams = ParamsOf<typeof botGroupsCreateSchema>;
export interface BotGroupsCreateResult {
    readonly group: BotGroupProfile;
}

export type BotGroupsUpdateParams = ParamsOf<typeof botGroupsUpdateSchema>;
export interface BotGroupsUpdateResult {
    readonly group: BotGroupProfile;
}

export type BotGroupsDeleteParams = ParamsOf<typeof botGroupsDeleteSchema>;
export interface BotGroupsDeleteResult {
    readonly groupId: string;
    readonly deleted: boolean;
}

export type BotGroupsHistoryParams = ParamsOf<typeof botGroupsHistorySchema>;
export interface BotGroupsHistoryResult {
    readonly groupId: string;
    readonly messages: BotGroupMessage[];
    readonly hasMore: boolean;
}

export type BotGroupsSendParams = ParamsOf<typeof botGroupsSendSchema>;
export interface BotGroupsSendResult {
    readonly message: BotGroupMessage;
}

export type BotGroupsAbortParams = ParamsOf<typeof botGroupsAbortSchema>;
export interface BotGroupsAbortResult {
    readonly groupId: string;
    readonly abortedBots: number;
}

export type BotTemplatesListParams = ParamsOf<typeof botTemplatesListSchema>;
export interface BotTemplatesListResult {
    readonly templates: BotTemplateSummary[];
}

export type BotTemplatesSaveFromBotParams = ParamsOf<typeof botTemplatesSaveFromBotSchema>;
export interface BotTemplatesSaveFromBotResult {
    readonly template: BotTemplateSummary;
}

export type BotTemplatesImportDirParams = ParamsOf<typeof botTemplatesImportDirSchema>;
export interface BotTemplatesImportDirResult {
    readonly template: BotTemplateSummary;
}

export type BotTemplatesDeleteParams = ParamsOf<typeof botTemplatesDeleteSchema>;
export interface BotTemplatesDeleteResult {
    readonly templateId: string;
    readonly deleted: boolean;
}
