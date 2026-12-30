/**
 * Flat underline tab bar shown beneath SessionInfo for a bot view. A bot
 * carries several parallel activities — the owner's DM, group chat execution
 * traces, peer-bot task exchanges, external IM-bridge conversations, and
 * scheduled-job runs — and the tabs + optional session switcher let the user
 * inspect each one without mixing contexts.
 */

import { ArrowLeft } from "lucide-react";
import type { KeyboardEvent } from "react";
import { useT } from "../../i18n/useI18n";
import type { BotActivityTabKey, BotSessionDescriptor } from "../../lib/botSessionLabels";
import { Button } from "../ui/Button";
import { StatusDot } from "../ui/StatusDot";
import { type TabItem, TabList } from "../ui/TabList";

interface BotDmTab {
    readonly key: BotActivityTabKey;
    readonly count?: number;
    readonly unread?: boolean;
}

export interface BotDmSessionTabsProps {
    readonly tabs: readonly BotDmTab[];
    readonly activeTab: BotActivityTabKey;
    readonly onSelectTab: (tab: BotActivityTabKey) => void;
    readonly activeSessions?: readonly BotSessionDescriptor[];
    readonly activeSessionId?: string;
    readonly onSelectSession?: (sessionId: string) => void;
    readonly backToGroup?: { readonly id: string; readonly name: string };
    readonly onReturnToGroup?: (groupId: string) => void;
}

const TAB_I18N_KEYS: Record<BotActivityTabKey, string> = {
    direct: "bots.tabDirectChat",
    group: "bots.tabGroupChats",
    peer: "bots.tabPeerTasks",
    im: "bots.tabExternalIm",
    scheduled: "bots.tabScheduledJobs",
};

export function BotDmSessionTabs({
    tabs,
    activeTab,
    onSelectTab,
    activeSessions,
    activeSessionId,
    onSelectSession,
    backToGroup,
    onReturnToGroup,
}: BotDmSessionTabsProps) {
    const { t } = useT();
    if (tabs.length <= 1 && !backToGroup) return null;

    const items: TabItem<BotActivityTabKey>[] = tabs.map((tab) => ({
        value: tab.key,
        label: t(TAB_I18N_KEYS[tab.key]),
        count: tab.count !== undefined && tab.count > 0 ? tab.count : undefined,
        trailing:
            tab.unread && tab.key !== activeTab ? (
                <StatusDot
                    tone="ok"
                    className="bot-dm-tabs__dot"
                    title={t("bots.peerDmUnreadHint")}
                />
            ) : undefined,
    }));

    const showSwitcher =
        activeTab !== "direct" && activeSessions !== undefined && activeSessions.length > 1;

    const handleSwitcherKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!activeSessions || activeSessions.length === 0) return;
        const step =
            event.key === "ArrowRight" || event.key === "ArrowDown"
                ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? -1
                  : 0;
        const currentIndex = Math.max(
            0,
            activeSessions.findIndex((session) => session.id === activeSessionId),
        );
        const index =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? activeSessions.length - 1
                  : step === 0
                    ? -1
                    : (currentIndex + step + activeSessions.length) % activeSessions.length;
        if (index < 0) return;
        event.preventDefault();
        const next = activeSessions[index];
        if (!next) return;
        onSelectSession?.(next.id);
        event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")[index]?.focus();
    };

    return (
        <div className="bot-dm-tabs-bar">
            <div className="bot-dm-tabs-bar__row">
                <TabList
                    label={t("bots.sessionTabsLabel")}
                    value={activeTab}
                    items={items}
                    onValueChange={onSelectTab}
                    variant="underline"
                    className="bot-dm-tabs"
                />
                {backToGroup && onReturnToGroup && (
                    <Button
                        size="sm"
                        variant="ghost"
                        className="bot-dm-tabs-bar__back"
                        onClick={() => onReturnToGroup(backToGroup.id)}
                    >
                        <ArrowLeft size={12} aria-hidden="true" />
                        <span>{t("bots.backToGroup", { name: backToGroup.name })}</span>
                    </Button>
                )}
            </div>
            {showSwitcher && (
                <div
                    role="radiogroup"
                    aria-label={t("bots.sessionSwitcherLabel")}
                    className="bot-dm-session-switcher"
                    onKeyDown={handleSwitcherKeyDown}
                >
                    {activeSessions.map((session) => {
                        const active = session.id === activeSessionId;
                        const text = session.sublabel
                            ? `${session.label} · ${session.sublabel}`
                            : session.label;
                        return (
                            // biome-ignore lint/a11y/useSemanticElements: scrollable pill switcher uses radiogroup + roving focus with sublabels
                            <button
                                key={session.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                tabIndex={active ? 0 : -1}
                                className={`bot-dm-session-pill${active ? " is-active" : ""}`}
                                title={text}
                                onClick={() => onSelectSession?.(session.id)}
                            >
                                <span className="bot-dm-session-pill__label">{session.label}</span>
                                {session.sublabel && (
                                    <span className="bot-dm-session-pill__sublabel">
                                        {session.sublabel}
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
