/**
 * UpdatesTab — the top of the merged debug-and-updates page.
 *
 * The AboutBlock owns the app identity, the live background-service state and
 * the update check; the "background service" section below it keeps the
 * manual restart that applies restart-gated changes (channels, plugins, MCP
 * servers). The diagnostic toggles live in DebugTab, which renders right
 * after this one — the two tabs share the page, not their state.
 */

import { useEffect, useState } from "react";
import { useAutoClearError } from "../../hooks/primitives/useAutoClearError.ts";
import { useSidecarStatus } from "../../hooks/useSidecarStatus.ts";
import { useT } from "../../i18n/useI18n.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { getCurrentVersion } from "../../lib/updater.ts";
import { Callout } from "../ui/Callout.tsx";
import { RestartNotice } from "../ui/RestartNotice.tsx";
import { SettingsSection } from "../ui/SettingsSection.tsx";
import { AboutBlock, type AboutStatusTone } from "./AboutBlock.tsx";

export interface UpdatesTabProps {
    /** Client used to probe the background service's live state. */
    client: TacoClient;
    /** Currently known available update from the latest check, or null
     *  if the last check returned no update / errored. Drives both the
     *  status line and the secondary "Install" button. */
    updateAvailable: { version: string } | null;
    /** True while a check is in flight — disables the Check now button
     * to prevent duplicate GETs against the manifest endpoint. */
    checking: boolean;
    /** Last check error message, if any. Surfaced verbatim; the plugin
     *  throws human-readable strings ("signature verification failed",
     *  "404 Not Found") so users see what's actually wrong. */
    lastError: string | null;
    /** Triggers a fresh checkForUpdate() in the parent, which then
     *  updates updateAvailable + opens the dialog if applicable. */
    onCheck: () => void;
    /** Triggers sidecar disposeAll + re-ensure each workspace. Surfaces
     *  in the background-service section so users who changed a restart-gated
     *  setting (channels / plugins / MCP) can force the cycle without
     *  waiting for the per-pane flash banner. */
    onRestart: () => Promise<void>;
}

/** Last-check result — single source of truth so the parent doesn't have
 *  to recompute it. */
type Status = "checking" | "upToDate" | "available" | "error";

const STATUS_TONE: Record<Status, AboutStatusTone> = {
    checking: "muted",
    upToDate: "ok",
    available: "accent",
    error: "danger",
};

export function UpdatesTab(props: UpdatesTabProps) {
    const { t } = useT();
    const [currentVersion, setCurrentVersion] = useState<string | null>(null);
    const [restarting, setRestarting] = useState(false);
    const sidecarStatus = useSidecarStatus(props.client);
    const {
        error: restartError,
        fail: failRestart,
        clearError: clearRestartError,
    } = useAutoClearError();

    useEffect(() => {
        // getVersion() throws in dev (no Tauri runtime); swallow and
        // render the version as "—" so the tab doesn't crash the Settings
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
            <AboutBlock
                version={currentVersion}
                sidecarStatus={sidecarStatus}
                checking={props.checking}
                onCheck={props.onCheck}
                statusText={statusText}
                statusTone={STATUS_TONE[status]}
            />
            <SettingsSection title={t("settings.updates.advancedTitle")}>
                <RestartNotice
                    message={t("settings.updates.advancedDesc")}
                    restartLabel={t("settings.updates.restartSidecar")}
                    restartingLabel={t("settings.updates.restarting")}
                    restarting={restarting}
                    onRestart={() => void restartSidecar()}
                />
            </SettingsSection>
            {restartError && (
                <Callout tone="warn" role="alert">
                    {restartError}
                </Callout>
            )}
        </div>
    );
}
