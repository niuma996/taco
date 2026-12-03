/**
 * IM workspace policy coordination: resolves policy editor views (including
 * global + extension command permission rules), persists channel/chat policy
 * edits, invalidates affected cached IM workspaces in notice-before-dispose
 * order, and fans out policy/channel status notifications.
 */

import { join } from "node:path";
import { asWorkspaceId, type SupportedLocale, type WorkspaceId } from "@taco-ai/protocol";
import type { ArtifactChannelSettings } from "../artifacts/artifactChannelSettings.ts";
import type { Snapshot } from "../artifacts/artifactStore.ts";
import type { ConversationRouter } from "../channels/conversationRouter.ts";
import {
    chatPolicyKey,
    describeImChatOverrides,
    describeImPolicyRules,
    describeImPolicySources,
    type ImRoute,
    resolveChannelDefaultFromDocument,
} from "../channels/imWorkspacePolicy.ts";
import type { ImWorkspacePolicyStore } from "../channels/imWorkspacePolicyStore.ts";
import type { ChannelRegistry } from "../channels/registry.ts";
import { makeImSessionsRoot } from "../channels/virtualWorkspace.ts";
import { readGlobalConfig, validateCommandPermissions } from "../config/config.ts";
import { tacoHome } from "../config/tacoHome.ts";
import { activateExtensions } from "../extensions/activation.ts";
import type { ExtensionRegistry } from "../extensions/index.ts";
import { createLogger } from "../lib/logger.ts";
import type { ImPolicyControl } from "../runtime/serverRpcSurface.ts";

const log = createLogger("sidecar");

/**
 * Per-locale notice sent once per IM workspace when local tools are first
 * enabled. Keyed by the client's `uiLocale` from `initialize`. Anything not in
 * the table (including undefined locale before handshake) falls back to English.
 */
const IM_TOOLS_ENABLED_NOTICES: Readonly<Record<SupportedLocale, string>> = {
    en: "Local tools are enabled for this chat. Commands run inside the authorised directory and are gated by the admin rule set.",
    zh: "此对话已启用本地工具。命令将在已授权目录执行,并受管理员规则限制。",
};

export function imToolsEnabledNotice(locale: SupportedLocale | undefined): string {
    return IM_TOOLS_ENABLED_NOTICES[locale ?? "en"] ?? IM_TOOLS_ENABLED_NOTICES.en;
}

export interface ImPolicyCoordinatorDeps {
    readonly store: ImWorkspacePolicyStore;
    readonly channelRegistry: ChannelRegistry;
    readonly extensionRegistry?: ExtensionRegistry;
    readonly getConversationRouter: () => ConversationRouter | undefined;
    readonly disposeWorkspace: (cwd: WorkspaceId) => Promise<void>;
    readonly emitWorkspacesInvalidated: (workspace: WorkspaceId, channelId: string) => void;
    readonly broadcastPolicyChanged: (channelId: string) => void;
    readonly broadcastChannelStatusForId: (channelId: string) => void;
}

export class ImPolicyCoordinator {
    /** Control surface consumed by the `imPolicy.*` handlers. */
    readonly control: ImPolicyControl;

    constructor(private readonly deps: ImPolicyCoordinatorDeps) {
        this.control = {
            get: (params) => this.get(params),
            setChannelDefault: (channelId, patch) => this.setChannelDefault(channelId, patch),
            setChatOverride: (route, patch) => this.setChatOverride(route, patch),
            clearChatOverride: (input, channelId) => this.clearChatOverride(input, channelId),
        };
    }

    /** Whether a queued artifact snapshot is still eligible for IM delivery under live route + policy. */
    canDeliverArtifact(record: Snapshot, artifactSettings: ArtifactChannelSettings): boolean {
        const target = record.delivery?.target;
        if (!target || !artifactSettings.enabled(target.channelId)) return false;
        const route = this.deps
            .getConversationRouter()
            ?.findRouteByWorkspace(record.workspace, record.sessionId);
        if (
            !route ||
            route.channelId !== target.channelId ||
            route.peerId !== target.peerId ||
            route.chatId !== target.chatId
        )
            return false;
        const policy = this.deps.store.resolve(route);
        return policy.tools.fsTools === "allow" && policy.executionDir.mode === "per-chat";
    }

    /**
     * Drop every cached IM workspace for a channel after an admin policy write.
     * Enqueues `im.workspaces_invalidated` notices BEFORE disposing each
     * workspace so frames reach clients before session events and listeners are
     * torn down.
     *
     * TRADEOFF: this releases attached sessions and interrupts any in-flight
     * turn on those workspaces. Acceptable for a low-frequency admin action;
     * must not be wired into a hot path (e.g. every inbound message).
     */
    async invalidateWorkspaces(channelId: string): Promise<void> {
        const keys = this.deps.channelRegistry.workspacesForChannel(channelId);
        for (const key of keys) {
            this.deps.emitWorkspacesInvalidated(asWorkspaceId(key), channelId);
        }
        for (const key of keys) {
            await this.deps.disposeWorkspace(asWorkspaceId(key));
        }
    }

    async setChannelDefault(
        channelId: string,
        patch: Parameters<ImWorkspacePolicyStore["setChannelDefault"]>[1],
    ): Promise<void> {
        await this.deps.store.setChannelDefault(channelId, patch);
        await this.afterPolicyMutation(channelId);
    }

    async setChatOverride(
        route: Parameters<ImWorkspacePolicyStore["setChatOverride"]>[0],
        patch: Parameters<ImWorkspacePolicyStore["setChatOverride"]>[1],
    ): Promise<void> {
        await this.deps.store.setChatOverride(route, patch);
        await this.afterPolicyMutation(route.channelId);
    }

    async clearChatOverride(
        input: { route: ImRoute } | { chatKey: string },
        channelId: string,
    ): Promise<void> {
        if ("route" in input) {
            await this.deps.store.clearChatOverride(input.route);
        } else {
            await this.deps.store.clearChatOverrideByKey(channelId, input.chatKey);
        }
        await this.afterPolicyMutation(channelId);
    }

    private async afterPolicyMutation(channelId: string): Promise<void> {
        await this.invalidateWorkspaces(channelId);
        this.deps.broadcastPolicyChanged(channelId);
        this.deps.broadcastChannelStatusForId(channelId);
    }

    private async get(
        params: Parameters<ImPolicyControl["get"]>[0],
    ): ReturnType<ImPolicyControl["get"]> {
        const channelId = params.channelId;
        const doc = this.deps.store.readDocument(channelId);
        const conversations = this.deps.getConversationRouter()?.listAll(channelId) ?? [];
        const overrides = describeImChatOverrides(doc, channelId, conversations);
        const peerId = params.peerId;
        const chatId = params.chatId;
        const wantsChat = !!(peerId && chatId);
        const route: ImRoute | null = wantsChat
            ? {
                  channelId,
                  peerId: peerId as string,
                  chatId: chatId as string,
              }
            : null;
        const chatOverride = route ? (doc.chats?.[chatPolicyKey(route)] ?? null) : null;
        const resolved = route
            ? this.deps.store.resolve(route)
            : resolveChannelDefaultFromDocument(doc);
        const commandPermissions = await this.globalRules(channelId);
        return {
            channelId,
            scope: wantsChat ? "chat" : "channel",
            channelDefault: doc.default ?? {},
            resolved,
            chatOverride,
            hasOverride: chatOverride !== null,
            overrides,
            sources: describeImPolicySources(doc, route),
            rules: describeImPolicyRules(doc, route, commandPermissions),
        };
    }

    /**
     * Global rules an IM workspace on `channelId` evaluates against: the user's
     * `commandPermissions` plus extension allow-rules. A malformed `taco.json`
     * yields no global rules instead of failing the policy editor.
     */
    private async globalRules(channelId: string): Promise<{ allow: string[]; deny: string[] }> {
        let allow: string[] = [];
        let deny: string[] = [];
        try {
            const base = validateCommandPermissions(
                readGlobalConfig().commandPermissions,
                "taco.json",
            );
            allow = base.allow ?? [];
            deny = base.deny ?? [];
        } catch (e) {
            log.warn(`imPolicy.get: ignoring invalid commandPermissions: ${String(e)}`);
        }
        const extensions = await activateExtensions(this.deps.extensionRegistry, {
            cwd: join(makeImSessionsRoot(tacoHome(), channelId), "scratch"),
            isIm: true,
        });
        try {
            return {
                allow: Array.from(new Set([...allow, ...extensions.commandPermissionRules()])),
                deny,
            };
        } finally {
            await extensions.dispose();
        }
    }
}
