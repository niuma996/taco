/**
 * useBotDmNavigation — encapsulates bot DM navigation, auto-selection when
 * entering bot mode, peer-DM unread clearing, and per-bot activity tab state
 * (direct / peer / IM / scheduled). Shares the caller's latest-request guard
 * so workspace, IM, and bot navigations cancel one another cleanly.
 */

import {
    asSessionId,
    asWorkspaceId,
    BOT_CWD_PREFIX,
    type BotGroupProfile,
    type BotProfile,
    makeBotCwd,
    type SupportedLocale,
} from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { BotDmTabKey } from "../components/bots/BotDmSessionTabs";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import type { WorkspaceMode } from "../lib/conversationMode";
import type { UseBotClusterResult } from "./useBotCluster";

interface BotActivitySessions {
    readonly peer: readonly string[];
    readonly im: readonly string[];
    readonly scheduled: readonly string[];
}

const EMPTY_BOT_ACTIVITY_SIDS: BotActivitySessions = {
    peer: [],
    im: [],
    scheduled: [],
};

export interface UseBotDmNavigationInput {
    readonly client: TacoClient;
    readonly botCluster: UseBotClusterResult;
    readonly conversationMode: WorkspaceMode;
    readonly activeCwd: string;
    readonly activeSid: string | undefined;
    readonly uiLanguage: SupportedLocale;
    readonly openBotWorkspace: (
        cwd: string,
        sid?: string,
        isCurrent?: () => boolean,
        opts?: { readonly onboard?: boolean; readonly uiLocale?: SupportedLocale },
    ) => Promise<boolean>;
    readonly beginSessionOpenRequest: () => () => boolean;
}

export interface UseBotDmNavigationResult {
    readonly openBotDm: (bot: BotProfile) => void;
    readonly activeGroup: BotGroupProfile | undefined;
    readonly activeDrawerBot: BotProfile | undefined;
    readonly botDmTabs: { key: BotDmTabKey; count?: number; unread?: boolean }[];
    readonly activeBotDmTab: BotDmTabKey;
    readonly selectBotDmTab: (tab: BotDmTabKey) => void;
}

export function useBotDmNavigation({
    client,
    botCluster,
    conversationMode,
    activeCwd,
    activeSid,
    uiLanguage,
    openBotWorkspace,
    beginSessionOpenRequest,
}: UseBotDmNavigationInput): UseBotDmNavigationResult {
    const openBotDm = useCallback(
        (bot: BotProfile): void => {
            botCluster.setActiveGroupId(null);
            const botCwd = makeBotCwd(bot.id);
            const isCurrent = beginSessionOpenRequest();
            // Always consult `bots.onboard` when opening a bot DM: the sidecar
            // checks whether any DM chat history exists — attaching the existing
            // chat if so, or proactively sending the opening message if not.
            void openBotWorkspace(botCwd, undefined, isCurrent, {
                onboard: true,
                uiLocale: uiLanguage,
            });
        },
        [beginSessionOpenRequest, botCluster.setActiveGroupId, openBotWorkspace, uiLanguage],
    );

    const autoSelectedBotModeRef = useRef(false);
    useEffect(() => {
        if (conversationMode !== "bot") {
            autoSelectedBotModeRef.current = false;
            return;
        }
        if (botCluster.activeGroupId || activeCwd.startsWith(BOT_CWD_PREFIX)) return;
        if (autoSelectedBotModeRef.current) return;
        const primary = botCluster.bots[0];
        if (!primary) return;
        autoSelectedBotModeRef.current = true;
        openBotDm(primary);
    }, [activeCwd, botCluster.activeGroupId, botCluster.bots, conversationMode, openBotDm]);

    const activeGroup =
        conversationMode === "bot" && botCluster.activeGroupId
            ? botCluster.groups.find((group) => group.id === botCluster.activeGroupId)
            : undefined;

    const activeDrawerBot =
        !botCluster.activeGroupId && activeCwd?.startsWith(BOT_CWD_PREFIX)
            ? botCluster.bots.find((b) => makeBotCwd(b.id) === activeCwd)
            : undefined;

    const activeBotPeerSid = activeDrawerBot?.peerDmSessionId;
    const viewingPeerDm = Boolean(
        activeDrawerBot &&
            activeSid &&
            (activeSid === activeBotPeerSid || activeSid.startsWith("peer-")),
    );

    useEffect(() => {
        if (activeDrawerBot && viewingPeerDm) {
            botCluster.clearPeerDmUnread(activeDrawerBot.id);
        }
    }, [activeDrawerBot, viewingPeerDm, botCluster.clearPeerDmUnread]);

    // Unified activity view: a bot carries parallel sessions (peer tasks,
    // external IM, scheduled jobs). Listed per drawer open so the tab bar can
    // show only the activities that actually exist. The live state is part of
    // the query key: a new IM/scheduled session typically arrives together
    // with an idle→thinking transition, which refetches the list.
    const activeBotCwd = activeDrawerBot ? makeBotCwd(activeDrawerBot.id) : undefined;
    const activeBotLiveState = activeDrawerBot
        ? botCluster.botStatusById[activeDrawerBot.id]
        : undefined;
    const botActivityQuery = useQuery({
        queryKey: ["bot-activity-sessions", activeBotCwd, activeBotLiveState],
        enabled: activeBotCwd !== undefined,
        retry: false,
        staleTime: 5_000,
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            const res = await client.sessionList({
                workspace: asWorkspaceId(activeBotCwd as string),
                limit: 100,
            });
            const ids = (res.sessions ?? []).map((entry) => entry.id);
            return {
                peer: ids.filter((id) => id.startsWith("peer-")),
                im: ids.filter((id) => id.startsWith("im-bridge-")),
                scheduled: ids.filter((id) => id.startsWith("sched")),
            };
        },
    });
    const botActivitySids = botActivityQuery.data ?? EMPTY_BOT_ACTIVITY_SIDS;

    const botDmTabs = useMemo(() => {
        if (!activeDrawerBot) return [];
        const unread = Boolean(botCluster.peerDmUnreadByBotId[activeDrawerBot.id]);
        const tabs: { key: BotDmTabKey; count?: number; unread?: boolean }[] = [{ key: "direct" }];
        if (botActivitySids.peer.length > 0 || unread || activeBotPeerSid) {
            tabs.push({
                key: "peer",
                count: botActivitySids.peer.length,
                unread,
            });
        }
        if (botActivitySids.im.length > 0) {
            tabs.push({ key: "im", count: botActivitySids.im.length });
        }
        if (botActivitySids.scheduled.length > 0) {
            tabs.push({ key: "scheduled", count: botActivitySids.scheduled.length });
        }
        return tabs;
    }, [activeDrawerBot, activeBotPeerSid, botActivitySids, botCluster.peerDmUnreadByBotId]);

    const activeBotDmTab: BotDmTabKey = activeSid?.startsWith("peer-")
        ? "peer"
        : activeSid?.startsWith("im-bridge-")
          ? "im"
          : activeSid?.startsWith("sched")
            ? "scheduled"
            : "direct";

    const selectBotDmTab = useCallback(
        (tab: BotDmTabKey) => {
            if (!activeDrawerBot) return;
            if (tab === "direct") {
                openBotDm(activeDrawerBot);
                return;
            }
            if (tab === "peer") {
                botCluster.clearPeerDmUnread(activeDrawerBot.id);
            }
            const sids =
                tab === "peer"
                    ? botActivitySids.peer
                    : tab === "im"
                      ? botActivitySids.im
                      : botActivitySids.scheduled;
            // sessionList is sorted newest-first.
            const sid = sids[0];
            if (sid) {
                const isCurrent = beginSessionOpenRequest();
                void openBotWorkspace(makeBotCwd(activeDrawerBot.id), asSessionId(sid), isCurrent);
            }
        },
        [
            activeDrawerBot,
            beginSessionOpenRequest,
            botActivitySids,
            botCluster.clearPeerDmUnread,
            openBotDm,
            openBotWorkspace,
        ],
    );

    return {
        openBotDm,
        activeGroup,
        activeDrawerBot,
        botDmTabs,
        activeBotDmTab,
        selectBotDmTab,
    };
}
