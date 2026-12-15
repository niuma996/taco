/**
 * resolveTopbarContext — pure derivation of the topbar center context chip and
 * quick-config action for Workspace, IM, and Bot modes. Extracted from App.tsx
 * so shell chrome stays cleanly testable and decoupled from main state.
 */

import {
    BOT_CWD_PREFIX,
    type BotGroupProfile,
    type BotProfile,
    IM_CWD_PREFIX,
    type ImConversationEntry,
    makeBotCwd,
    makeImCwd,
    parseImCwd,
} from "@taco-ai/protocol";
import type { ConfigModalSection } from "../hooks/useConfigModalState";
import type { WorkspaceMode } from "./conversationMode";
import { lastSegment } from "./workspaceStorage";

export interface TopbarContextModel {
    targetLabel: string;
    meta?: string;
    actionLabel: string;
    actionDisabled: boolean;
    onOpenConfig: () => void;
}

export interface ResolveTopbarContextInput {
    conversationMode: WorkspaceMode;
    activeCwd: string;
    owningWorkspaceCwd: string;
    conversations: readonly ImConversationEntry[] | null;
    bots: readonly BotProfile[];
    groups: readonly BotGroupProfile[];
    activeGroupId: string | null;
    t: (key: string, params?: Record<string, unknown>) => string;
    openConfigModal: (options: {
        section: ConfigModalSection;
        mode?: WorkspaceMode;
        targetCwd?: string;
    }) => void;
    openBotGroupDialog: (group: BotGroupProfile) => void;
}

export function resolveTopbarContext({
    conversationMode,
    activeCwd,
    owningWorkspaceCwd,
    conversations,
    bots,
    groups,
    activeGroupId,
    t,
    openConfigModal,
    openBotGroupDialog,
}: ResolveTopbarContextInput): TopbarContextModel {
    if (conversationMode === "bot") {
        const activeGroup = activeGroupId ? groups.find((g) => g.id === activeGroupId) : undefined;
        if (activeGroup) {
            return {
                targetLabel: activeGroup.name,
                meta: t("bots.memberCount", { count: activeGroup.memberBotIds.length }),
                actionLabel: t("shell.configBot"),
                actionDisabled: false,
                onOpenConfig: () => openBotGroupDialog(activeGroup),
            };
        }
        const activeBot = activeCwd.startsWith(BOT_CWD_PREFIX)
            ? bots.find((b) => makeBotCwd(b.id) === activeCwd)
            : undefined;
        return {
            targetLabel: activeBot?.name ?? t("shell.noActiveTarget"),
            meta: activeBot ? `@${activeBot.handle}` : undefined,
            actionLabel: t("shell.configBot"),
            actionDisabled: !activeBot,
            onOpenConfig: () =>
                openConfigModal({
                    section: "agents",
                    mode: "bot",
                    targetCwd: activeBot ? makeBotCwd(activeBot.id) : undefined,
                }),
        };
    }

    if (conversationMode === "im") {
        const parsed = activeCwd.startsWith(IM_CWD_PREFIX) ? parseImCwd(activeCwd) : null;
        const entry = conversations?.find(
            (c) => makeImCwd(c.channelId, c.peerId, c.chatId) === activeCwd,
        );
        return {
            targetLabel: entry?.name ?? parsed?.peerId ?? t("shell.noActiveTarget"),
            meta: entry?.channelId ?? parsed?.channelId,
            actionLabel: t("shell.configIm"),
            actionDisabled: !activeCwd.startsWith(IM_CWD_PREFIX),
            onOpenConfig: () =>
                openConfigModal({
                    section: "tools",
                    mode: "im",
                    targetCwd: activeCwd,
                }),
        };
    }

    const localCwd =
        activeCwd && !activeCwd.startsWith(IM_CWD_PREFIX) && !activeCwd.startsWith(BOT_CWD_PREFIX)
            ? activeCwd
            : "";
    return {
        targetLabel: localCwd ? lastSegment(localCwd) : t("shell.noActiveTarget"),
        meta:
            localCwd && owningWorkspaceCwd && owningWorkspaceCwd !== localCwd
                ? lastSegment(owningWorkspaceCwd)
                : undefined,
        actionLabel: t("shell.configWorkspace"),
        actionDisabled: !localCwd,
        onOpenConfig: () =>
            openConfigModal({
                section: "agents",
                mode: "workspace",
                targetCwd: localCwd || undefined,
            }),
    };
}
