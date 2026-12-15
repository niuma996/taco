/**
 * Flat underline tab bar shown beneath SessionInfo for a bot view. A bot
 * carries several parallel activities — the owner's DM, peer-bot task
 * exchanges, external IM-bridge conversations, and scheduled-job runs — and
 * the tabs let the user switch between them without mixing contexts. Tabs
 * appear only when that activity actually exists (e.g. a bot with no IM
 * bindings shows no IM tab).
 */

import { useT } from "../../i18n/useI18n";
import { StatusDot } from "../ui/StatusDot";
import { type TabItem, TabList } from "../ui/TabList";

export type BotDmTabKey = "direct" | "peer" | "im" | "scheduled";

interface BotDmTab {
    readonly key: BotDmTabKey;
    readonly count?: number;
    readonly unread?: boolean;
}

export interface BotDmSessionTabsProps {
    readonly tabs: readonly BotDmTab[];
    readonly activeTab: BotDmTabKey;
    readonly onSelectTab: (tab: BotDmTabKey) => void;
}

const TAB_I18N_KEYS: Record<BotDmTabKey, string> = {
    direct: "bots.tabDirectChat",
    peer: "bots.tabPeerTasks",
    im: "bots.tabExternalIm",
    scheduled: "bots.tabScheduledJobs",
};

export function BotDmSessionTabs({ tabs, activeTab, onSelectTab }: BotDmSessionTabsProps) {
    const { t } = useT();
    if (tabs.length <= 1) return null;

    const items: TabItem<BotDmTabKey>[] = tabs.map((tab) => ({
        value: tab.key,
        label: `${t(TAB_I18N_KEYS[tab.key])}${tab.count !== undefined && tab.count > 0 ? ` (${tab.count})` : ""}`,
        trailing:
            tab.unread && tab.key !== activeTab ? (
                <StatusDot
                    tone="ok"
                    className="bot-dm-tabs__dot"
                    title={t("bots.peerDmUnreadHint")}
                />
            ) : undefined,
    }));

    return (
        <TabList
            label={t("bots.sessionTabsLabel")}
            value={activeTab}
            items={items}
            onValueChange={onSelectTab}
            variant="underline"
        />
    );
}
