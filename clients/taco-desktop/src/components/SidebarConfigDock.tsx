/**
 * SidebarConfigDock — bottom floating island: outer mode badge, 2x2 capability buttons (Agents/Skills/Memory/Tools with useTargetCapabilityCounts), and settings trigger (⌘, / Ctrl+,) with update dot.
 */

import { Bot, Brain, CalendarClock, Settings, Sparkles, TriangleAlert, Wrench } from "lucide-react";
import type { TargetCapabilityCounts } from "../hooks/useTargetCapabilityCounts";
import { useT } from "../i18n/useI18n";
import type { WorkspaceMode } from "../lib/conversationMode";
import { Badge } from "./ui/Badge";

export type ConfigDockSection =
    | "agents"
    | "skills"
    | "memory"
    | "tools"
    | "mcp"
    | "plugins"
    | "channels"
    | "schedules"
    | "settings";

export interface SidebarConfigDockProps {
    mode: WorkspaceMode;
    activeSection?: ConfigDockSection | null;
    counts: TargetCapabilityCounts;
    /** A bot group has no scoped capability target, so its quick-launch grid is omitted. */
    hideCapabilities?: boolean;
    hasUpdateBadge?: boolean;
    onOpenSection: (section: ConfigDockSection) => void;
}

const CAPABILITY_ITEMS: ReadonlyArray<{
    section: "agents" | "skills" | "memory" | "tools";
    icon: typeof Bot;
    labelKey: string;
}> = [
    { section: "agents", icon: Bot, labelKey: "activity.agents" },
    { section: "skills", icon: Sparkles, labelKey: "activity.skills" },
    { section: "memory", icon: Brain, labelKey: "activity.memory" },
    { section: "tools", icon: Wrench, labelKey: "activity.tools" },
];

const MODE_LABEL_KEY: Record<WorkspaceMode, string> = {
    workspace: "workspaceMode.workspace",
    im: "workspaceMode.im",
    bot: "workspaceMode.bot",
};

const MODE_BADGE_TONE: Record<WorkspaceMode, "accent" | "info" | "inherit"> = {
    workspace: "accent",
    im: "info",
    bot: "inherit",
};

export function SidebarConfigDock({
    mode,
    activeSection = null,
    counts,
    hideCapabilities = false,
    hasUpdateBadge = false,
    onOpenSection,
}: SidebarConfigDockProps) {
    const { t } = useT();
    const isMac =
        typeof document !== "undefined" && document.documentElement.dataset.platform === "macos";
    return (
        <nav className="sidebar-config-dock" aria-label={t("shell.configDockLabel")}>
            <div className="sidebar-config-dock__head">
                <span className="sidebar-config-dock__title">{t("shell.configDockTitle")}</span>
                <Badge tone={MODE_BADGE_TONE[mode]} size="xs">
                    <span className={`ui-mode-dot ui-mode-dot--${mode}`} aria-hidden="true" />
                    {t(MODE_LABEL_KEY[mode])}
                </Badge>
            </div>

            {!hideCapabilities && (
                <>
                    <div className="sidebar-config-dock__grid">
                        {CAPABILITY_ITEMS.map(({ section, icon: Icon, labelKey }) => {
                            const count = counts[section];
                            const active = activeSection === section;
                            return (
                                <button
                                    key={section}
                                    type="button"
                                    className={`sidebar-dock-btn${active ? " is-active" : ""}`}
                                    aria-current={active ? "page" : undefined}
                                    onClick={() => onOpenSection(section)}
                                >
                                    <Icon
                                        size={14}
                                        className="sidebar-dock-btn__icon"
                                        aria-hidden="true"
                                    />
                                    <span className="sidebar-dock-btn__label">{t(labelKey)}</span>
                                    <span className="sidebar-dock-btn__count ui-tabular">
                                        {count === null ? "—" : count}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                    <button
                        type="button"
                        className={`sidebar-dock-btn sidebar-dock-schedules${activeSection === "schedules" ? " is-active" : ""}`}
                        aria-current={activeSection === "schedules" ? "page" : undefined}
                        onClick={() => onOpenSection("schedules")}
                    >
                        <CalendarClock
                            size={14}
                            className="sidebar-dock-btn__icon"
                            aria-hidden="true"
                        />
                        <span className="sidebar-dock-btn__label">{t("activity.schedules")}</span>
                        {counts.schedulesHasAlert ? (
                            <TriangleAlert
                                size={12}
                                className="sidebar-dock-alert-icon"
                                role="img"
                                aria-label={t("schedules.filter.alert")}
                            />
                        ) : null}
                        <span className="sidebar-dock-btn__count ui-tabular">
                            {counts.schedules === null ? "—" : counts.schedules}
                        </span>
                    </button>
                </>
            )}

            <div className="sidebar-config-dock__footer">
                <button
                    type="button"
                    className={`sidebar-dock-settings${activeSection === "settings" ? " is-active" : ""}`}
                    aria-current={activeSection === "settings" ? "page" : undefined}
                    onClick={() => onOpenSection("settings")}
                >
                    <Settings size={14} aria-hidden="true" />
                    <span className="sidebar-dock-settings__label">
                        {t("shell.configDockAllSettings")}
                    </span>
                    <kbd className="sidebar-dock-settings__kbd">{isMac ? "⌘," : "Ctrl+,"}</kbd>
                    {hasUpdateBadge && (
                        <span
                            role="img"
                            className="sidebar-dock-update-dot"
                            aria-label={t("activity.badgeUpdateAvailable")}
                        />
                    )}
                </button>
            </div>
        </nav>
    );
}
