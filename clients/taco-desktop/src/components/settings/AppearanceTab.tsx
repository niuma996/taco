/**
 * AppearanceTab — Settings drawer "Appearance" tab: light/dark/system theme,
 * UI language, and which conversation list opens on startup.
 *
 * Subscribes to `globalConfig.ts`; changes are reactive via useTheme writing
 * `data-theme` for immediate effect. Language changes trigger
 * `i18n.changeLanguage` via the subscriber set up in
 * `wireI18nToClientSettings()`.
 *
 * The startup preference is not a client setting: it lives in
 * `~/.taco/desktop.json`, which both dev and the packaged build read.
 */

import type { WorkspaceId } from "@taco-ai/protocol";
import { Folder, Languages, MessagesSquare, Monitor, Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useGlobalConfig } from "../../hooks/primitives/useGlobalConfig.ts";
import { useSaveConfigPatch } from "../../hooks/primitives/useSaveConfigPatch.ts";
import { useChannelAvailability } from "../../hooks/useChannelAvailability.ts";
import { SUPPORTED_UI_LANGUAGES, type SupportedUiLanguage } from "../../i18n/index.ts";
import { useT, useUiLanguage } from "../../i18n/useI18n.ts";
import type { ThemePreference } from "../../lib/clientSettings.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import type { WorkspaceMode } from "../../lib/conversationMode.ts";
import { readDesktopConfig, writeDesktopConfig } from "../../lib/desktopConfig.ts";
import { OptionCardGroup } from "../ui/OptionCardGroup.tsx";

export interface AppearanceTabProps {
    client: TacoClient;
    /** The active workspace, used to reach the process-level channels RPC. */
    workspace?: WorkspaceId | null;
}

const OPTIONS: ReadonlyArray<{
    value: ThemePreference;
    labelKey:
        | "settings.themeOptionLight"
        | "settings.themeOptionDark"
        | "settings.themeOptionSystem";
    icon: ReactNode;
}> = [
    { value: "light", labelKey: "settings.themeOptionLight", icon: <Sun size={18} /> },
    { value: "dark", labelKey: "settings.themeOptionDark", icon: <Moon size={18} /> },
    { value: "system", labelKey: "settings.themeOptionSystem", icon: <Monitor size={18} /> },
];

export function AppearanceTab(props: AppearanceTabProps) {
    const state = useGlobalConfig();
    const { save, saving, error } = useSaveConfigPatch(props.client);
    const { t } = useT();

    const current: ThemePreference = state.client.theme ?? "system";
    const uiLanguage = useUiLanguage();

    const saveLanguage = async (next: SupportedUiLanguage): Promise<void> => {
        await save({ kind: "client", patch: { uiLanguage: next } });
    };

    // The startup preference lives in desktop.json — the sidecar never reads
    // it, and localStorage would split dev and packaged origins.
    const [startupMode, setStartupMode] = useState<WorkspaceMode | undefined>(undefined);
    const [startupLoaded, setStartupLoaded] = useState(false);
    const [startupSaving, setStartupSaving] = useState(false);
    const [startupError, setStartupError] = useState<string | null>(null);
    useEffect(() => {
        let cancelled = false;
        void readDesktopConfig().then((config) => {
            if (cancelled) return;
            setStartupMode(config.startupMode);
            setStartupLoaded(true);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const channels = useChannelAvailability(props.client, props.workspace ?? undefined);
    const channelsUnavailable = channels.settled && !channels.canUseChannels;

    const saveStartupMode = async (next: WorkspaceMode): Promise<void> => {
        setStartupSaving(true);
        setStartupError(null);
        try {
            await writeDesktopConfig({ startupMode: next });
            setStartupMode(next);
        } catch (e) {
            setStartupError(e instanceof Error ? e.message : String(e));
        } finally {
            setStartupSaving(false);
        }
    };

    return (
        <section className="settings-tab">
            <h3>{t("settings.appearanceTitle")}</h3>
            <p className="settings-tab-desc">{t("settings.appearanceDesc")}</p>
            <div className="settings-row">
                <OptionCardGroup<ThemePreference>
                    value={current}
                    items={OPTIONS.map((option) => ({
                        value: option.value,
                        label: t(option.labelKey),
                        icon: option.icon,
                    }))}
                    onValueChange={(next) => void save({ kind: "client", patch: { theme: next } })}
                    disabled={saving}
                    label={t("app.theme")}
                />
            </div>
            <section className="settings-tab-subsection">
                <h3>{t("settings.languageTitle")}</h3>
                <p className="settings-tab-desc">{t("settings.languageDesc")}</p>
                <div className="settings-row">
                    <OptionCardGroup<SupportedUiLanguage>
                        value={uiLanguage}
                        items={SUPPORTED_UI_LANGUAGES.map((language) => ({
                            value: language,
                            label:
                                language === "zh"
                                    ? t("settings.languageOptionZh")
                                    : t("settings.languageOptionEn"),
                            icon: <Languages size={18} />,
                        }))}
                        onValueChange={(next) => void saveLanguage(next)}
                        disabled={saving}
                        label={t("app.language")}
                    />
                </div>
            </section>
            <section className="settings-tab-subsection">
                <h3>{t("settings.startupModeTitle")}</h3>
                <p className="settings-tab-desc">{t("settings.startupModeDesc")}</p>
                <div className="settings-row">
                    <OptionCardGroup<WorkspaceMode>
                        value={startupMode ?? "workspace"}
                        items={[
                            {
                                value: "workspace",
                                label: t("settings.startupOptionWorkspace"),
                                icon: <Folder size={18} />,
                            },
                            {
                                value: "im",
                                label: t("settings.startupOptionChannels"),
                                icon: <MessagesSquare size={18} />,
                                description: channelsUnavailable
                                    ? t("settings.startupChannelsUnavailable")
                                    : undefined,
                                disabled: channelsUnavailable,
                            },
                        ]}
                        onValueChange={(next) => void saveStartupMode(next)}
                        disabled={!startupLoaded || startupSaving}
                        label={t("settings.startupModeTitle")}
                    />
                </div>
                {startupError && (
                    <div className="error-banner" role="alert">
                        {startupError}
                    </div>
                )}
            </section>
            {saving && (
                <div className="settings-row">
                    <span className="settings-saving">{t("app.saving")}</span>
                </div>
            )}
            {error && (
                <div className="error-banner" role="alert">
                    {error}
                </div>
            )}
        </section>
    );
}
