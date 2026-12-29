/**
 * BotsSidebar — left sidebar for the third conversation mode (`mode === "bot"`).
 * Lists first-class bots (DM workspaces) and bot groups with search, create
 * actions, live group activity dots, and quick bot profile editing.
 */

import {
    type BotGroupProfile,
    type BotLiveState,
    type BotProfile,
    makeBotCwd,
} from "@taco-ai/protocol";
import { Plus, Settings2, SlidersHorizontal } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BotAvatar } from "../components/bots/BotAvatar";
import { BotGroupAvatar } from "../components/bots/BotGroupAvatar";
import { Badge } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/EmptyState";
import { IconButton } from "../components/ui/IconButton";
import { SearchInput } from "../components/ui/SearchInput";
import { StatusDot } from "../components/ui/StatusDot";
import type { BotGroupMemberLiveState } from "../hooks/useBotCluster";
import { useT } from "../i18n/useI18n";

export interface BotsSidebarProps {
    bots: readonly BotProfile[];
    groups: readonly BotGroupProfile[];
    loading: boolean;
    error: string | null;
    activeCwd: string;
    activeGroupId: string | null;
    memberStatusByGroup: Readonly<
        Record<string, Readonly<Record<string, BotGroupMemberLiveState>>>
    >;
    botStatusById?: Readonly<Record<string, BotLiveState>>;
    peerDmUnreadByBotId?: Readonly<Record<string, true>>;
    onSelectBot: (bot: BotProfile) => void;
    onSelectGroup: (group: BotGroupProfile) => void;
    onNewBot: () => void;
    onNewGroup: () => void;
    onEditBot: (botId: string) => void;
    /** Optional hover shortcut to open scoped configuration directly for a bot. */
    onConfigureBot?: (botId: string) => void;
    onEditGroup: (group: BotGroupProfile) => void;
    onRetry: () => void;
    focusSearchSeq?: number;
}

export function BotsSidebar({
    bots,
    groups,
    loading,
    error,
    activeCwd,
    activeGroupId,
    memberStatusByGroup,
    botStatusById = {},
    peerDmUnreadByBotId = {},
    onSelectBot,
    onSelectGroup,
    onNewBot,
    onNewGroup,
    onEditBot,
    onConfigureBot,
    onEditGroup,
    onRetry,
    focusSearchSeq,
}: BotsSidebarProps) {
    const { t } = useT();
    const [query, setQuery] = useState("");
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const prevFocusSearchSeqRef = useRef(focusSearchSeq ?? 0);
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const previousQueryRef = useRef(query);
    const lastRevealedTargetRef = useRef<string | null>(null);
    const normalized = query.trim().toLowerCase();

    useEffect(() => {
        const next = focusSearchSeq ?? 0;
        if (next <= prevFocusSearchSeqRef.current) return;
        prevFocusSearchSeqRef.current = next;
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
    }, [focusSearchSeq]);

    useLayoutEffect(() => {
        if (previousQueryRef.current === query) return;
        previousQueryRef.current = query;
        lastRevealedTargetRef.current = null;
        if (scrollContainerRef.current) {
            scrollContainerRef.current.scrollTop = 0;
        }
    }, [query]);

    const botSidebarItemCount = bots.length + groups.length;
    useLayoutEffect(() => {
        if (!activeGroupId && !activeCwd) {
            lastRevealedTargetRef.current = null;
            return;
        }
        if (botSidebarItemCount === 0) return;
        const container = scrollContainerRef.current;
        if (!container) return;
        const targetKey = `${normalized}\0${activeGroupId ? `group:${activeGroupId}` : `bot:${activeCwd}`}`;
        if (lastRevealedTargetRef.current === targetKey) return;
        const targetEl = container.querySelector<HTMLElement>(".bots-sidebar__item.is-active");
        if (!targetEl) return;
        lastRevealedTargetRef.current = targetKey;
        targetEl.scrollIntoView?.({ block: "nearest" });
    }, [activeCwd, activeGroupId, botSidebarItemCount, normalized]);

    const filteredBots = useMemo(
        () =>
            normalized
                ? bots.filter(
                      (b) =>
                          b.name.toLowerCase().includes(normalized) ||
                          b.handle.toLowerCase().includes(normalized),
                  )
                : bots,
        [bots, normalized],
    );

    const botById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);

    const filteredGroups = useMemo(
        () =>
            normalized ? groups.filter((g) => g.name.toLowerCase().includes(normalized)) : groups,
        [groups, normalized],
    );

    return (
        <aside className="conversation-sidebar bots-sidebar" aria-label={t("workspaceMode.bot")}>
            <div className="bots-sidebar__search">
                <SearchInput
                    inputRef={searchInputRef}
                    value={query}
                    onValueChange={setQuery}
                    placeholder={t("bots.searchPlaceholder")}
                    aria-label={t("bots.searchPlaceholder")}
                    clearLabel={t("pane.clearSearch")}
                />
            </div>

            {error && (
                <div className="bots-sidebar__error" role="alert">
                    <span>{error}</span>
                    <button type="button" className="bots-link-btn" onClick={onRetry}>
                        {t("conversationNav.retry")}
                    </button>
                </div>
            )}

            <div className="bots-sidebar__scroll" ref={scrollContainerRef}>
                <section className="bots-sidebar__section">
                    <div className="bots-sidebar__header">
                        <span className="bots-sidebar__title">{t("bots.sectionBots")}</span>
                        <IconButton size="sm" aria-label={t("bots.newBot")} onClick={onNewBot}>
                            <Plus size={14} aria-hidden="true" />
                        </IconButton>
                    </div>
                    {filteredBots.length === 0 ? (
                        <EmptyState
                            description={loading ? t("bots.loading") : t("bots.emptyBots")}
                        />
                    ) : (
                        <ul className="bots-sidebar__list">
                            {filteredBots.map((bot) => {
                                const selected =
                                    activeGroupId === null && activeCwd === makeBotCwd(bot.id);
                                const live = botStatusById[bot.id];
                                const running = live === "thinking" || live === "speaking";
                                return (
                                    <li
                                        key={bot.id}
                                        className={`bots-sidebar__item${selected ? " is-active" : ""}${running ? " is-live" : ""}`}
                                    >
                                        <button
                                            type="button"
                                            className="bots-sidebar__select"
                                            onClick={() => onSelectBot(bot)}
                                        >
                                            <BotAvatar
                                                bot={bot}
                                                size="md"
                                                liveState={botStatusById[bot.id]}
                                            />
                                            <span className="bots-sidebar__meta">
                                                <span className="bots-sidebar__name-row">
                                                    <span className="bots-sidebar__name">
                                                        {bot.name}
                                                    </span>
                                                    {bot.isMaster && (
                                                        <Badge tone="inherit" size="xs">
                                                            {t("bots.masterBadge")}
                                                        </Badge>
                                                    )}
                                                    {peerDmUnreadByBotId[bot.id] && (
                                                        <StatusDot
                                                            tone="ok"
                                                            className="bots-sidebar__peer-dot"
                                                            title={t("bots.peerDmUnreadHint")}
                                                        />
                                                    )}
                                                </span>
                                                <span className="bots-sidebar__sub">
                                                    @{bot.handle}
                                                </span>
                                            </span>
                                        </button>
                                        {onConfigureBot && (
                                            <IconButton
                                                size="sm"
                                                aria-label={t("shell.configureTarget", {
                                                    name: bot.name,
                                                })}
                                                title={t("shell.configureTarget", {
                                                    name: bot.name,
                                                })}
                                                className="bots-sidebar__action"
                                                onClick={() => onConfigureBot(bot.id)}
                                            >
                                                <SlidersHorizontal size={13} aria-hidden="true" />
                                            </IconButton>
                                        )}
                                        <IconButton
                                            size="sm"
                                            aria-label={t("bots.profileTitle")}
                                            className="bots-sidebar__action"
                                            onClick={() => onEditBot(bot.id)}
                                        >
                                            <Settings2 size={13} aria-hidden="true" />
                                        </IconButton>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </section>

                <section className="bots-sidebar__section">
                    <div className="bots-sidebar__header">
                        <span className="bots-sidebar__title">{t("bots.sectionGroups")}</span>
                        <IconButton
                            size="sm"
                            aria-label={t("bots.newGroup")}
                            onClick={onNewGroup}
                            disabled={bots.length === 0}
                        >
                            <Plus size={14} aria-hidden="true" />
                        </IconButton>
                    </div>
                    {filteredGroups.length === 0 ? (
                        <EmptyState description={t("bots.emptyGroups")} />
                    ) : (
                        <ul className="bots-sidebar__list">
                            {filteredGroups.map((group) => {
                                const selected = activeGroupId === group.id;
                                const busyCount = Object.values(
                                    memberStatusByGroup[group.id] ?? {},
                                ).filter(
                                    (status) =>
                                        status.state === "thinking" || status.state === "speaking",
                                ).length;
                                const groupMembers = group.memberBotIds
                                    .map((id) => botById.get(id))
                                    .filter((b): b is BotProfile => b !== undefined);
                                return (
                                    <li
                                        key={group.id}
                                        className={`bots-sidebar__item${selected ? " is-active" : ""}${busyCount > 0 ? " is-live" : ""}`}
                                    >
                                        <button
                                            type="button"
                                            className="bots-sidebar__select"
                                            onClick={() => onSelectGroup(group)}
                                        >
                                            <BotGroupAvatar members={groupMembers} size="md" />
                                            <span className="bots-sidebar__meta">
                                                <span className="bots-sidebar__name">
                                                    {group.name}
                                                </span>
                                                <span className="bots-sidebar__sub">
                                                    {t("bots.memberCount", {
                                                        count: group.memberBotIds.length,
                                                    })}
                                                </span>
                                            </span>
                                            {busyCount > 0 && (
                                                <span
                                                    className="bots-sidebar__live-dot"
                                                    aria-hidden="true"
                                                />
                                            )}
                                        </button>
                                        <IconButton
                                            size="sm"
                                            aria-label={t("bots.editGroupTitle")}
                                            className="bots-sidebar__action"
                                            onClick={() => onEditGroup(group)}
                                        >
                                            <Settings2 size={13} aria-hidden="true" />
                                        </IconButton>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </section>
            </div>
        </aside>
    );
}
