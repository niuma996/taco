/**
 * TopbarQuickActions — notification bell, language / theme shortcuts, and
 * optional runtime popover slots (`checkpoints`, `workQueue`)
 * in the title bar.
 *
 * Uses shared ui/DropdownMenu and ui/IconButton (`size="xl"`) so every topbar
 * control shares the exact same DESIGN.md elevation, pill geometry, and motion.
 */

import { Check, Languages, Monitor, Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";

import { useGlobalConfig } from "../hooks/primitives/useGlobalConfig.ts";
import { SUPPORTED_UI_LANGUAGES, type SupportedUiLanguage } from "../i18n/index.ts";
import { useT, useUiLanguage } from "../i18n/useI18n.ts";
import type { ThemePreference } from "../lib/clientSettings.ts";
import { writeClientSettings } from "../lib/globalConfig.ts";
import type { AppNotification, ApprovalNotificationTarget } from "../lib/notifications.ts";
import { NotificationBell } from "./NotificationBell.tsx";
import { DropdownMenu, DropdownMenuItem } from "./ui/DropdownMenu.tsx";
import { BAR_ICON, IconButton } from "./ui/IconButton.tsx";

const THEME_OPTIONS: ReadonlyArray<{
    value: ThemePreference;
    labelKey:
        | "settings.themeOptionLight"
        | "settings.themeOptionDark"
        | "settings.themeOptionSystem";
}> = [
    { value: "light", labelKey: "settings.themeOptionLight" },
    { value: "dark", labelKey: "settings.themeOptionDark" },
    { value: "system", labelKey: "settings.themeOptionSystem" },
];

function ThemeIcon({ pref }: { pref: ThemePreference }) {
    if (pref === "light") return <Sun {...BAR_ICON} />;
    if (pref === "dark") return <Moon {...BAR_ICON} />;
    return <Monitor {...BAR_ICON} />;
}

function QuickMenu({
    label,
    icon,
    items,
    value,
    onSelect,
}: {
    label: string;
    icon: ReactNode;
    items: ReadonlyArray<{ value: string; label: string }>;
    value: string;
    onSelect: (value: string) => void;
}) {
    return (
        <DropdownMenu
            align="end"
            sideOffset={6}
            trigger={
                <IconButton
                    size="xl"
                    className="topbar-utility-btn"
                    aria-label={label}
                    title={label}
                >
                    {icon}
                </IconButton>
            }
        >
            {items.map((item) => (
                <DropdownMenuItem key={item.value} onSelect={() => onSelect(item.value)}>
                    <span className="topbar-menu-check">
                        {item.value === value && <Check size={12} aria-hidden="true" />}
                    </span>
                    <span className="ui-menu-label">{item.label}</span>
                </DropdownMenuItem>
            ))}
        </DropdownMenu>
    );
}

export interface TopbarQuickActionsProps {
    notifications: AppNotification[];
    /** Optional checkpoints popover (rendered only in workspace mode). */
    checkpoints?: ReactNode;
    /** Unified work queue + pending approvals popover. */
    workQueue?: ReactNode;
    onOpenApproval?: (target: ApprovalNotificationTarget) => void;
    onDismissNotification: (id: number) => void;
    onClearNotifications: () => void;
    /**
     * Receives each row that lands while the bell is closed. App toasts the
     * ones `toastsOnArrival` selects; the rest are left to the badge.
     */
    onNewNotification?: (notification: AppNotification) => void;
}

export function TopbarQuickActions({
    notifications,
    checkpoints,
    workQueue,
    onDismissNotification,
    onClearNotifications,
    onNewNotification,
    onOpenApproval,
}: TopbarQuickActionsProps) {
    const { t } = useT();
    const uiLanguage = useUiLanguage();
    const theme: ThemePreference = useGlobalConfig().client.theme ?? "system";

    return (
        <div className="topbar-quick-actions">
            {checkpoints}
            {workQueue}
            <NotificationBell
                notifications={notifications}
                onDismiss={onDismissNotification}
                onClearAll={onClearNotifications}
                onNewArrival={onNewNotification}
                onOpenApproval={onOpenApproval}
            />
            <QuickMenu
                label={t("app.language")}
                icon={<Languages {...BAR_ICON} />}
                value={uiLanguage}
                items={SUPPORTED_UI_LANGUAGES.map((lng) => ({
                    value: lng,
                    label:
                        lng === "zh"
                            ? t("settings.languageOptionZh")
                            : t("settings.languageOptionEn"),
                }))}
                onSelect={(next) =>
                    void writeClientSettings({ uiLanguage: next as SupportedUiLanguage })
                }
            />
            <QuickMenu
                label={t("app.theme")}
                icon={<ThemeIcon pref={theme} />}
                value={theme}
                items={THEME_OPTIONS.map((o) => ({
                    value: o.value,
                    label: t(o.labelKey),
                }))}
                onSelect={(next) => void writeClientSettings({ theme: next as ThemePreference })}
            />
        </div>
    );
}
