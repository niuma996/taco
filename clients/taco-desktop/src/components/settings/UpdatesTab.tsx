/**
 * UpdatesTab — Settings drawer "App" tab.
 *
 * Surfaces the desktop updater as a user-initiated check (no auto-popup
 * on cold start; the discoverability is the badge on the Settings
 * activity-rail entry). Shows:
 *   - current binary version (from tauri.app.getVersion())
 *   - last check result: "up to date" / "available: vX.Y.Z" / "failed"
 *   - Check now button that re-runs the manifest query and, if a new
 *     version is found, opens the UpdateDialog so the user can install.
 *
 * The dialog itself lives in App.tsx so it can stay mounted across
 * Settings tab switches; this tab only triggers the check + hands
 * the dialog open-state back via `onOpenDialog`.
 *
 * A secondary "Advanced" section exposes a manual restart-background-service
 * button — the lifecycle entry point for users who changed a setting that
 * takes effect only after a restart (channels, plugins, MCP servers) and want
 * to confirm the change without waiting for the per-pane flash banner.
 */

import { useEffect, useState } from "react";
import { useAutoClearError } from "../../hooks/primitives/useAutoClearError.ts";
import { useT } from "../../i18n/useI18n.ts";
import { getCurrentVersion } from "../../lib/updater.ts";
import { Button } from "../ui/Button.tsx";
import { RestartButton } from "../ui/RestartButton.tsx";

export interface UpdatesTabProps {
    /** Currently known available update from the latest check, or null
     *  if the last check returned no update / errored. Drives both the
     *  status line and the secondary "Install" button. */
    updateAvailable: { version: string } | null;
    /** True while a check is in flight — disables the Check now button
     *  to prevent duplicate GETs against the manifest endpoint. */
    checking: boolean;
    /** Last check error message, if any. Surfaced verbatim; the plugin
     *  throws human-readable strings ("signature verification failed",
     *  "404 Not Found") so users see what's actually wrong. */
    lastError: string | null;
    /** Triggers a fresh checkForUpdate() in the parent, which then
     *  updates updateAvailable + opens the dialog if applicable. */
    onCheck: () => void;
    /** Triggers sidecar disposeAll + re-ensure each workspace. Surfaces
     *  in the Advanced section so users who changed a restart-gated
     *  setting (channels / plugins / MCP) can force the cycle without
     *  waiting for the per-pane flash banner. */
    onRestart: () => Promise<void>;
}

/** Last-check result — single source of truth so the parent doesn't have
 *  to recompute it. */
type Status = "checking" | "upToDate" | "available" | "error";

export function UpdatesTab(props: UpdatesTabProps) {
    const { t } = useT();
    const [currentVersion, setCurrentVersion] = useState<string | null>(null);
    const [restarting, setRestarting] = useState(false);
    const {
        error: restartError,
        fail: failRestart,
        clearError: clearRestartError,
    } = useAutoClearError();

    useEffect(() => {
        // getVersion() throws in dev (no Tauri runtime); swallow and
        // render the row as "—" so the tab doesn't crash the Settings
        // view for non-desktop users.
        void getCurrentVersion()
            .then(setCurrentVersion)
            .catch(() => setCurrentVersion(null));
    }, []);

    const status: Status = props.checking
        ? "checking"
        : props.lastError
          ? "error"
          : props.updateAvailable
            ? "available"
            : "upToDate";

    const statusText = (() => {
        switch (status) {
            case "checking":
                return t("settings.updates.statusChecking");
            case "error":
                return t("settings.updates.statusError", { error: props.lastError ?? "" });
            case "available":
                return t("settings.updates.statusAvailable", {
                    version: props.updateAvailable?.version ?? "",
                });
            case "upToDate":
                return t("settings.updates.statusUpToDate");
        }
    })();

    const restartSidecar = async () => {
        clearRestartError();
        setRestarting(true);
        try {
            await props.onRestart();
        } catch (e) {
            failRestart(e);
        } finally {
            setRestarting(false);
        }
    };

    return (
        <div className="settings-tab">
            <h3>{t("settings.updates.title")}</h3>
            <p className="settings-tab-desc">{t("settings.updates.desc")}</p>
            <div className="settings-row">
                <div className="settings-row-label">{t("settings.updates.currentVersion")}</div>
                <div className="settings-row-value">{currentVersion ?? "—"}</div>
            </div>
            {/* Status rides directly under the version row — no "Status" label;
                the per-state color below is what distinguishes the states. */}
            <div className="settings-row-status" data-status={status}>
                {statusText}
            </div>
            <div className="settings-row-block">
                <Button
                    className="updates-tab-action"
                    loading={props.checking}
                    onClick={props.onCheck}
                >
                    {props.checking
                        ? t("settings.updates.statusChecking")
                        : t("settings.updates.checkNow")}
                </Button>
            </div>
            <h3 className="settings-tab-h3-secondary">{t("settings.updates.advancedTitle")}</h3>
            <p className="settings-tab-desc">{t("settings.updates.advancedDesc")}</p>
            <div className="settings-row-block">
                <RestartButton
                    className="updates-tab-action"
                    label={t("settings.updates.restartSidecar")}
                    restartingLabel={t("settings.updates.restarting")}
                    restarting={restarting}
                    onClick={() => void restartSidecar()}
                />
            </div>
            {restartError && (
                <div className="error-banner" role="alert">
                    {restartError}
                </div>
            )}
        </div>
    );
}
