/**
 * AppBotGroupStage — the bot group chat view.
 *
 * The group pane is the bot mode's main stage: it replaces the chat view while
 * a group is active and shares the sidebar toggle and the right-side config
 * drawer with it. Extracted so `App.tsx` keeps the mode switch and the cluster
 * wiring, not the pane's prop wall.
 */
import {
    asWorkspaceId,
    type BotGroupProfile,
    type BotProfile,
    type MessageQuoteInput,
} from "@taco-ai/protocol";
import { useCallback, useRef } from "react";
import type { UseBotClusterResult } from "../hooks/useBotCluster";
import type { SupportedUiLanguage } from "../i18n/index.ts";
import type { StageFn } from "../lib/attachments";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { BotGroupPane } from "../views/BotGroupPane";

export interface AppBotGroupStageProps {
    client: TacoClient;
    botCluster: UseBotClusterResult;
    group: BotGroupProfile;
    uiLanguage: SupportedUiLanguage;
    configOpen: boolean;
    onToggleConfig: () => void;
    onEditGroup: (group: BotGroupProfile) => void;
    openBotDm: (bot: BotProfile) => void;
    onInspectMemberSession?: (botId: string, groupId: string) => void;
}

const EMPTY_MESSAGES: readonly never[] = [];
const EMPTY_MEMBER_STATUSES: Readonly<Record<string, never>> = {};

export function AppBotGroupStage({
    client,
    botCluster,
    group,
    uiLanguage,
    configOpen,
    onToggleConfig,
    onEditGroup,
    openBotDm,
    onInspectMemberSession,
}: AppBotGroupStageProps) {
    const {
        sendGroupMessage,
        abortGroup,
        loadGroupHistory,
        updateGroup,
        deleteGroup,
        clearGroupErrors,
        bots,
    } = botCluster;
    const botsRef = useRef(bots);
    botsRef.current = bots;
    const groupRef = useRef(group);
    groupRef.current = group;
    const onEditGroupRef = useRef(onEditGroup);
    onEditGroupRef.current = onEditGroup;
    const openBotDmRef = useRef(openBotDm);
    openBotDmRef.current = openBotDm;

    const handleSend = useCallback(
        (
            text: string,
            options?: {
                readonly attachments?: string[];
                readonly quotes?: MessageQuoteInput[];
            },
        ) =>
            sendGroupMessage(group.id, text, {
                ...options,
                uiLocale: uiLanguage,
            }),
        [sendGroupMessage, group.id, uiLanguage],
    );

    const handleStageAttachment: StageFn = useCallback(
        (source) =>
            client.attachmentStage({
                workspace: asWorkspaceId(`botgroup://${group.id}`),
                ...source,
            }),
        [client, group.id],
    );

    const handleAbort = useCallback(() => abortGroup(group.id), [abortGroup, group.id]);
    const handleAbortMember = useCallback(
        (botId: string) => abortGroup(group.id, botId),
        [abortGroup, group.id],
    );
    const handleLoadOlder = useCallback(
        (beforeMsgId: string) => loadGroupHistory(group.id, beforeMsgId),
        [loadGroupHistory, group.id],
    );
    const handleEditGroup = useCallback(() => onEditGroupRef.current(groupRef.current), []);
    const handleDeleteGroup = useCallback(() => deleteGroup(group.id), [deleteGroup, group.id]);
    const handleClearErrors = useCallback(
        () => clearGroupErrors(group.id),
        [clearGroupErrors, group.id],
    );
    const handleToggleAutoRelayPaused = useCallback(
        async (paused: boolean) => {
            await updateGroup({ groupId: group.id, autoRelayPaused: paused });
        },
        [updateGroup, group.id],
    );
    const handleOpenBot = useCallback((botId: string) => {
        const target = botsRef.current.find((b) => b.id === botId);
        if (target) openBotDmRef.current(target);
    }, []);
    const onInspectRef = useRef(onInspectMemberSession);
    onInspectRef.current = onInspectMemberSession;
    const handleInspectMemberSession = useCallback(
        (botId: string) => {
            onInspectRef.current?.(botId, group.id);
        },
        [group.id],
    );

    return (
        <BotGroupPane
            group={group}
            bots={bots}
            messages={botCluster.messagesByGroup[group.id] ?? EMPTY_MESSAGES}
            hasMore={botCluster.hasMoreByGroup[group.id] ?? false}
            loadingHistory={botCluster.loadingHistoryByGroup[group.id] ?? false}
            memberStatuses={botCluster.memberStatusByGroup[group.id] ?? EMPTY_MEMBER_STATUSES}
            draftStore={botCluster.draftStore}
            onSend={handleSend}
            onStageAttachment={handleStageAttachment}
            onAbort={handleAbort}
            onAbortMember={handleAbortMember}
            onLoadOlder={handleLoadOlder}
            onEditGroup={handleEditGroup}
            onDeleteGroup={handleDeleteGroup}
            onClearErrors={handleClearErrors}
            onToggleAutoRelayPaused={handleToggleAutoRelayPaused}
            onOpenBot={handleOpenBot}
            onInspectMemberSession={onInspectMemberSession ? handleInspectMemberSession : undefined}
            configOpen={configOpen}
            onToggleConfig={onToggleConfig}
        />
    );
}
