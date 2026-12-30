/**
 * useBotDmNavigation — encapsulates bot DM navigation, parallel activity tab
 * state (direct / group / peer / IM / scheduled), multi-session descriptors,
 * read-only inspection metadata, and group↔trace jumps.
 */

import {
    asSessionId,
    asWorkspaceId,
    BOT_CWD_PREFIX,
    type BotGroupProfile,
    type BotProfile,
    makeBotCwd,
    type SessionListEntry,
    type SupportedLocale,
} from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n/useI18n";
import {
    type BotActivityTabKey,
    type BotSessionDescriptor,
    classifyBotSession,
    describeBotSession,
} from "../lib/botSessionLabels";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import type { WorkspaceMode } from "../lib/conversationMode";
import type { UseBotClusterResult } from "./useBotCluster";

interface BotActivitySessions {
    readonly group: readonly SessionListEntry[];
    readonly peer: readonly SessionListEntry[];
    readonly im: readonly SessionListEntry[];
    readonly scheduled: readonly SessionListEntry[];
}

const EMPTY_BOT_ACTIVITY: BotActivitySessions = {
    group: [],
    peer: [],
    im: [],
    scheduled: [],
};

export interface BotSessionInspectionNotice {
    readonly kind: "group" | "peer" | "scheduled";
    readonly group?: { readonly id: string; readonly name: string };
    readonly sourceLabel?: string;
}

export interface UseBotDmNavigationInput {
    readonly client: TacoClient;
    readonly botCluster: UseBotClusterResult;
    readonly conversationMode: WorkspaceMode;
    readonly activeCwd: string;
    readonly activeSid: string | undefined;
    readonly loadingSid?: string;
    readonly uiLanguage: SupportedLocale;
    readonly openBotWorkspace: (
        cwd: string,
        sid?: string,
        isCurrent?: () => boolean,
        opts?: { readonly onboard?: boolean; readonly uiLocale?: SupportedLocale },
    ) => Promise<boolean>;
    readonly beginSessionOpenRequest: () => () => boolean;
    readonly invalidateSessionOpenRequest: () => void;
}

export interface UseBotDmNavigationResult {
    readonly openBotDm: (bot: BotProfile) => void;
    readonly activeGroup: BotGroupProfile | undefined;
    readonly activeDrawerBot: BotProfile | undefined;
    readonly botDmTabs: { key: BotActivityTabKey; count?: number; unread?: boolean }[];
    readonly activeBotDmTab: BotActivityTabKey;
    readonly activeDisplaySid: string | undefined;
    readonly showBotDmTabsBar: boolean;
    readonly activeTabSessions: readonly BotSessionDescriptor[];
    readonly activeBotSessionNotice: BotSessionInspectionNotice | undefined;
    readonly selectBotDmTab: (tab: BotActivityTabKey) => void;
    readonly selectBotSession: (sessionId: string) => void;
    readonly openBotGroupSession: (botId: string, groupId: string) => void;
    readonly returnToGroup: (groupId: string) => void;
}

export function useBotDmNavigation({
    client,
    botCluster,
    conversationMode,
    activeCwd,
    activeSid,
    loadingSid,
    uiLanguage,
    openBotWorkspace,
    beginSessionOpenRequest,
    invalidateSessionOpenRequest,
}: UseBotDmNavigationInput): UseBotDmNavigationResult {
    const { t } = useT();
    const externalCallerLabel = t("bots.sessionPeerExternal");
    const deletedGroupLabel = t("bots.sessionDeletedGroup");
    const fallbackGroupLabel = t("bots.tabGroupChats");

    const [pendingTarget, setPendingTarget] = useState<{
        readonly botId: string;
        readonly sessionId: string;
        readonly token: number;
    } | null>(null);
    const pendingTokenRef = useRef(0);
    const clearPendingTarget = useCallback(() => {
        pendingTokenRef.current++;
        setPendingTarget(null);
    }, []);

    const openTargetSession = useCallback(
        (botId: string, sessionId: string) => {
            const token = ++pendingTokenRef.current;
            setPendingTarget({ botId, sessionId, token });
            const isCurrent = beginSessionOpenRequest();
            void openBotWorkspace(makeBotCwd(botId), asSessionId(sessionId), isCurrent).finally(
                () => {
                    setPendingTarget((cur) => (cur?.token === token ? null : cur));
                },
            );
        },
        [beginSessionOpenRequest, openBotWorkspace],
    );

    const openBotDm = useCallback(
        (bot: BotProfile): void => {
            clearPendingTarget();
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
        [
            beginSessionOpenRequest,
            botCluster.setActiveGroupId,
            clearPendingTarget,
            openBotWorkspace,
            uiLanguage,
        ],
    );

    const activeGroup =
        conversationMode === "bot" && botCluster.activeGroupId
            ? botCluster.groups.find((group) => group.id === botCluster.activeGroupId)
            : undefined;

    const activeDrawerBot =
        conversationMode === "bot" &&
        !botCluster.activeGroupId &&
        activeCwd?.startsWith(BOT_CWD_PREFIX)
            ? botCluster.bots.find((b) => makeBotCwd(b.id) === activeCwd)
            : undefined;

    const knownGroupSessionIds = useMemo<ReadonlySet<string>>(() => {
        const set = new Set<string>();
        if (!activeDrawerBot) return set;
        for (const group of botCluster.groups) {
            const sid = group.memberSessionIds?.[activeDrawerBot.id];
            if (sid) set.add(sid);
        }
        return set;
    }, [activeDrawerBot, botCluster.groups]);

    useEffect(() => {
        if (!pendingTarget) return;
        if (
            botCluster.activeGroupId !== null ||
            (activeDrawerBot?.id === pendingTarget.botId && activeSid === pendingTarget.sessionId)
        ) {
            setPendingTarget(null);
        }
    }, [activeDrawerBot?.id, activeSid, botCluster.activeGroupId, pendingTarget]);

    const pendingSid =
        pendingTarget && activeDrawerBot?.id === pendingTarget.botId
            ? pendingTarget.sessionId
            : undefined;
    const currentSid = pendingSid ?? loadingSid ?? activeSid;

    const activeBotPeerSid = activeDrawerBot?.peerDmSessionId;
    const viewingPeerDm = Boolean(
        activeDrawerBot &&
            currentSid &&
            (currentSid === activeBotPeerSid || currentSid.startsWith("peer-")),
    );

    useEffect(() => {
        if (activeDrawerBot && viewingPeerDm) {
            botCluster.clearPeerDmUnread(activeDrawerBot.id);
        }
    }, [activeDrawerBot, viewingPeerDm, botCluster.clearPeerDmUnread]);

    // Unified activity view: a bot carries parallel sessions (group executions,
    // peer tasks, external IM, scheduled jobs). Listed per drawer open so the
    // tab bar shows only activities that actually exist. The live state is part
    // of the query key so a newly started turn refreshes the list.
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
            return res.sessions ?? [];
        },
    });
    const botActivity = useMemo<BotActivitySessions>(() => {
        const sessions = botActivityQuery.data;
        if (!sessions) return EMPTY_BOT_ACTIVITY;
        const grouped: Record<Exclude<BotActivityTabKey, "direct">, SessionListEntry[]> = {
            group: [],
            peer: [],
            im: [],
            scheduled: [],
        };
        for (const entry of sessions) {
            const tab = classifyBotSession(entry.id, knownGroupSessionIds);
            if (tab !== "direct") grouped[tab].push(entry);
        }
        return grouped;
    }, [botActivityQuery.data, knownGroupSessionIds]);

    const activeBotDmTab: BotActivityTabKey = currentSid
        ? classifyBotSession(currentSid, knownGroupSessionIds)
        : "direct";

    const botDmTabs = useMemo(() => {
        if (!activeDrawerBot) return [];
        const unread = Boolean(botCluster.peerDmUnreadByBotId[activeDrawerBot.id]);
        const tabs: { key: BotActivityTabKey; count?: number; unread?: boolean }[] = [
            { key: "direct" },
        ];
        if (botActivity.group.length > 0 || activeBotDmTab === "group") {
            tabs.push({ key: "group", count: botActivity.group.length });
        }
        if (
            botActivity.peer.length > 0 ||
            unread ||
            activeBotPeerSid ||
            activeBotDmTab === "peer"
        ) {
            tabs.push({
                key: "peer",
                count: botActivity.peer.length,
                unread,
            });
        }
        if (botActivity.im.length > 0 || activeBotDmTab === "im") {
            tabs.push({ key: "im", count: botActivity.im.length });
        }
        if (botActivity.scheduled.length > 0 || activeBotDmTab === "scheduled") {
            tabs.push({ key: "scheduled", count: botActivity.scheduled.length });
        }
        return tabs;
    }, [
        activeDrawerBot,
        activeBotDmTab,
        activeBotPeerSid,
        botActivity,
        botCluster.peerDmUnreadByBotId,
    ]);

    const activeTabSessions = useMemo<readonly BotSessionDescriptor[]>(() => {
        if (!activeDrawerBot || activeBotDmTab === "direct") return [];
        const entries = botActivity[activeBotDmTab];
        const descriptors = entries.map((entry) =>
            describeBotSession({
                entry,
                botId: activeDrawerBot.id,
                bots: botCluster.bots,
                groups: botCluster.groups,
                groupsSettled: botCluster.settled,
                fallbackGroupLabel,
                externalCallerLabel,
                deletedGroupLabel,
            }),
        );
        // Defensively keep the currently open session visible if the list cache hasn't refreshed yet.
        if (currentSid && !descriptors.some((d) => d.id === currentSid)) {
            const synthetic: SessionListEntry = {
                id: asSessionId(currentSid),
                cwd: asWorkspaceId(makeBotCwd(activeDrawerBot.id)),
                filePath: "",
                createdAt: new Date().toISOString(),
                kind: "main",
            };
            descriptors.unshift(
                describeBotSession({
                    entry: synthetic,
                    botId: activeDrawerBot.id,
                    bots: botCluster.bots,
                    groups: botCluster.groups,
                    groupsSettled: botCluster.settled,
                    fallbackGroupLabel,
                    externalCallerLabel,
                    deletedGroupLabel,
                }),
            );
        }
        return descriptors;
    }, [
        activeDrawerBot,
        activeBotDmTab,
        currentSid,
        botActivity,
        botCluster.bots,
        botCluster.groups,
        botCluster.settled,
        fallbackGroupLabel,
        externalCallerLabel,
        deletedGroupLabel,
    ]);

    const activeBotSessionNotice = useMemo<BotSessionInspectionNotice | undefined>(() => {
        if (!activeDrawerBot || !currentSid) return undefined;
        const activeDesc = activeTabSessions.find((d) => d.id === currentSid);
        if (activeBotDmTab === "group") {
            return {
                kind: "group",
                ...(activeDesc?.groupId
                    ? { group: { id: activeDesc.groupId, name: activeDesc.label } }
                    : {}),
            };
        }
        if (activeBotDmTab === "scheduled") {
            return { kind: "scheduled" };
        }
        if (activeBotDmTab === "peer") {
            return {
                kind: "peer",
                ...(activeDesc?.sourceBotHandle
                    ? { sourceLabel: `@${activeDesc.sourceBotHandle}` }
                    : activeDesc?.sourceKind === "workspace"
                      ? { sourceLabel: externalCallerLabel }
                      : {}),
            };
        }
        return undefined;
    }, [activeDrawerBot, activeBotDmTab, currentSid, activeTabSessions, externalCallerLabel]);

    const showBotDmTabsBar = Boolean(
        activeDrawerBot &&
            (botDmTabs.length > 1 ||
                (activeBotSessionNotice?.kind === "group" && activeBotSessionNotice.group)),
    );

    const selectBotSession = useCallback(
        (sessionId: string) => {
            if (!activeDrawerBot) return;
            if (sessionId.startsWith("peer-")) {
                botCluster.clearPeerDmUnread(activeDrawerBot.id);
            }
            openTargetSession(activeDrawerBot.id, sessionId);
        },
        [activeDrawerBot, botCluster.clearPeerDmUnread, openTargetSession],
    );

    const selectBotDmTab = useCallback(
        (tab: BotActivityTabKey) => {
            if (!activeDrawerBot) return;
            if (tab === "direct") {
                openBotDm(activeDrawerBot);
                return;
            }
            if (tab === "peer") {
                botCluster.clearPeerDmUnread(activeDrawerBot.id);
            }
            const entries = botActivity[tab];
            // sessionList is sorted newest-first.
            const sid = entries[0]?.id ?? (tab === "peer" ? activeBotPeerSid : undefined);
            if (sid) openTargetSession(activeDrawerBot.id, sid);
        },
        [
            activeBotPeerSid,
            activeDrawerBot,
            botActivity,
            botCluster.clearPeerDmUnread,
            openBotDm,
            openTargetSession,
        ],
    );

    const openBotGroupSession = useCallback(
        (botId: string, groupId: string) => {
            const group = botCluster.groups.find((g) => g.id === groupId);
            const sid = group?.memberSessionIds?.[botId];
            if (!sid) return;
            botCluster.setActiveGroupId(null);
            openTargetSession(botId, sid);
        },
        [botCluster.groups, botCluster.setActiveGroupId, openTargetSession],
    );

    const returnToGroup = useCallback(
        (groupId: string) => {
            clearPendingTarget();
            invalidateSessionOpenRequest();
            botCluster.setActiveGroupId(groupId);
        },
        [botCluster.setActiveGroupId, clearPendingTarget, invalidateSessionOpenRequest],
    );

    return {
        openBotDm,
        activeGroup,
        activeDrawerBot,
        botDmTabs,
        activeBotDmTab,
        activeDisplaySid: currentSid,
        showBotDmTabsBar,
        activeTabSessions,
        activeBotSessionNotice,
        selectBotDmTab,
        selectBotSession,
        openBotGroupSession,
        returnToGroup,
    };
}
