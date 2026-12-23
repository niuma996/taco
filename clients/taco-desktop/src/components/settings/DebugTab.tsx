/**
 * DebugTab — debugMode toggle (TACO_DEBUG_LLM_PAYLOAD=1 LLM Dump panel) and llmDumpToFile toggle, both gated on Apply & Restart.
 * llmDumpToFile mirrors [taco:llm] lines to ~/.taco/logs/llm-dump.log (owner-only, 10 MiB x3 rotation), shown only when debugMode is on.
 * Persisted in ~/.taco/desktop.json so Rust reads it at spawn and filters stderr lines itself; sidecar never sees this toggle.
 */

import { useEffect, useState } from "react";
import { useAutoClearError } from "../../hooks/primitives/useAutoClearError.ts";
import { useT } from "../../i18n/useI18n.ts";
import { writeDesktopConfig } from "../../lib/desktopConfig.ts";
import {
    type GlobalConfigState,
    getGlobalConfig,
    subscribeGlobalConfig,
    writeClientSettings,
} from "../../lib/globalConfig.ts";
import { Callout } from "../ui/Callout.tsx";
import { RestartButton } from "../ui/RestartButton.tsx";
import { SettingsRow, SettingsSection } from "../ui/SettingsSection.tsx";
import { Switch } from "../ui/Switch.tsx";

export interface DebugTabProps {
    /**
     * Restart trigger callback (provided by App.tsx: `disposeAll` + re-ensure
     * each workspace). Implementations may surface a transitional "restarting"
     * state via the error banner.
     */
    onRestart: () => Promise<void>;
}

export function DebugTab(props: DebugTabProps) {
    const [state, setState] = useState<GlobalConfigState>(() => getGlobalConfig());
    const [saving, setSaving] = useState(false);
    const [restarting, setRestarting] = useState(false);
    const { error, fail, clearError } = useAutoClearError();
    const { t } = useT();

    useEffect(() => subscribeGlobalConfig(setState), []);

    const diskDebug = state.client.debugMode ?? false;
    const diskLlmDump = state.client.llmDumpToFile ?? false;
    // "Restarted" flag — reset to false after a toggle writes client settings;
    // set back to true after a successful restart. Restart is rare, so the
    // simplified rule is: any disk-value change implies "restart pending";
    // the restart button clears the flag on completion.
    const [restarted, setRestarted] = useState(true);

    const setDebug = async (next: boolean) => {
        setSaving(true);
        clearError();
        try {
            await writeClientSettings({ debugMode: next });
            // Mirror to desktop.json so the Tauri host reads it at spawn time
            // (prewarm / restart / reconnect all read the disk). The localStorage
            // write above only drives the instant UI toggle; Rust can't read it.
            // Awaiting here means `restarted` only flips after disk is durable,
            // so the user's subsequent Apply & Restart always sees the new value.
            await writeDesktopConfig({ debugMode: next });
            setRestarted(false);
        } catch (e) {
            fail(e);
        } finally {
            setSaving(false);
        }
    };

    const setLlmDump = async (next: boolean) => {
        setSaving(true);
        clearError();
        try {
            await writeClientSettings({ llmDumpToFile: next });
            // Mirror to desktop.json — same reason as debugMode: the Rust
            // stderr reader needs the on-disk value at spawn time.
            await writeDesktopConfig({ llmDumpToFile: next });
            setRestarted(false);
        } catch (e) {
            fail(e);
        } finally {
            setSaving(false);
        }
    };

    const applyAndRestart = async () => {
        setRestarting(true);
        clearError();
        try {
            await props.onRestart();
            setRestarted(true);
        } catch (e) {
            fail(e);
        } finally {
            setRestarting(false);
        }
    };

    return (
        <section className="settings-tab">
            <SettingsSection title={t("settings.tabDebug")}>
                <p className="settings-tab-desc">{t("settings.debugModeDesc")}</p>
                <SettingsRow
                    title={t("settings.debugModeEnabled")}
                    description={t("settings.debugModeToggleDesc")}
                    control={
                        <Switch
                            checked={diskDebug}
                            disabled={saving}
                            onChange={(next) => void setDebug(next)}
                            label={t("settings.debugModeEnabled")}
                        />
                    }
                />
                {diskDebug && (
                    <SettingsRow
                        title={t("settings.llmDumpToFileEnabled")}
                        description={t("settings.llmDumpToFileDesc")}
                        control={
                            <Switch
                                checked={diskLlmDump}
                                disabled={saving}
                                onChange={(next) => void setLlmDump(next)}
                                label={t("settings.llmDumpToFileEnabled")}
                            />
                        }
                    />
                )}
            </SettingsSection>
            {saving && <span className="settings-saving">{t("app.saving")}</span>}
            <Callout tone="warn">{t("settings.restartHint")}</Callout>
            {!restarted && (
                <div className="settings-tab-actions">
                    <RestartButton
                        label={t("settings.applyAndRestart")}
                        restartingLabel={t("settings.restarting")}
                        restarting={restarting}
                        onClick={() => void applyAndRestart()}
                    />
                </div>
            )}
            {error && (
                <Callout tone="warn" role="alert">
                    {error}
                </Callout>
            )}
        </section>
    );
}
