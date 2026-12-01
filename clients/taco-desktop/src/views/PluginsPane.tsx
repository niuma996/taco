import type {
    ExtensionPendingRestartDetail,
    ExtensionPendingRestartReason,
    ExtensionPermission,
    ExtensionSessionFailure,
    ExtensionStatusEntry,
    ExtensionsStatusResult,
    ExtensionWorkspaceStatus,
} from "@taco-ai/protocol";
import { type ReactElement, useState } from "react";
import { ContentHeader } from "../components/ContentHeader";
import { Button } from "../components/ui/Button.tsx";
import { Modal } from "../components/ui/Modal.tsx";
import { RestartButton } from "../components/ui/RestartButton.tsx";
import { Switch } from "../components/ui/Switch.tsx";
import { pendingDetails } from "../hooks/usePluginsPane";
import { useT } from "../i18n/useI18n";
import { PluginContributions } from "./PluginContributions";
import { type PluginSettingsAccess, PluginSettingsDialog } from "./PluginSettingsDialog";

export interface PluginsPaneProps {
    settings?: PluginSettingsAccess;
    status: ExtensionsStatusResult | null;
    loading: boolean;
    error: string | null;
    saving?: { name: string; disabled: boolean } | null;
    savedRunToggle?: { name: string; disabled: boolean } | null;
    /** The last saved toggle, whatever its scope. */
    savedToggle?: { name: string; disabled: boolean } | null;
    toggleError?: { name: string; message: string } | null;
    legacyPending?: ReadonlyMap<string, boolean>;
    hasRunningTasks?: boolean;
    onToggle: (name: string, nextDisabled: boolean) => void;
    pendingRestartCount: number;
    restarting: boolean;
    onRestart: () => void;
}

/** permission → i18n key, centralized here so TS flags a missing entry whenever `ExtensionPermission` gains a new member. */
const PERM_LABEL_KEY: Record<ExtensionPermission, string> = {
    context: "plugins.permContext",
    toolCall: "plugins.permToolCall",
    toolResult: "plugins.permToolResult",
    tools: "plugins.permTools",
    systemPrompt: "plugins.permSystemPrompt",
    tags: "plugins.permTags",
    commandPermissions: "plugins.permCommandPermissions",
    lifecycle: "plugins.permLifecycle",
    channels: "plugins.permChannels",
};

/** restart reason → i18n key. A new reason fails to compile until it has copy. */
const RESTART_REASON_KEY = {
    disable: "plugins.restartReasonDisable",
    enable: "plugins.restartReasonEnable",
    configuration: "plugins.restartReasonConfiguration",
    npmAdded: "plugins.restartReasonNpmAdded",
    npmRemoved: "plugins.restartReasonNpmRemoved",
    loadFailure: "plugins.restartReasonLoadFailure",
} as const satisfies Record<ExtensionPendingRestartReason, string>;

export function PluginsPane(props: PluginsPaneProps): ReactElement {
    const { t } = useT();
    const { status, loading, error, saving, pendingRestartCount, restarting, onRestart } = props;
    const [confirmRestart, setConfirmRestart] = useState(false);
    const [showPending, setShowPending] = useState(false);
    const hasPendingRestart = pendingRestartCount > 0 || restarting;
    const controlFor = (name: string, runningEnabled: boolean): ToggleControl => {
        const runScoped = status?.runScopedToggles?.includes(name) ?? false;
        const pending = runningEnabled
            ? status?.pendingRestart?.loadedButDisabled?.includes(name)
            : status?.pendingRestart?.disabledButEnabled?.includes(name);
        const savedEnabled =
            props.savedRunToggle?.name === name
                ? !props.savedRunToggle.disabled
                : pending
                  ? !runningEnabled
                  : runningEnabled;
        const legacyDisabled = props.legacyPending?.get(name);
        const isSaving = saving?.name === name;
        return {
            name,
            runningEnabled,
            enabled: isSaving
                ? !saving.disabled
                : legacyDisabled === undefined
                  ? savedEnabled
                  : !legacyDisabled,
            saving: isSaving,
            locked: Boolean(saving) || restarting,
            runScoped,
            error: props.toggleError?.name === name ? props.toggleError.message : undefined,
            change: (enabled) => props.onToggle(name, !enabled),
        };
    };

    return (
        <div className="plugins-pane">
            <ContentHeader
                title={t("plugins.title")}
                description={t("plugins.subtitle")}
                actions={
                    <div
                        className="plugins-apply"
                        data-visible={hasPendingRestart}
                        aria-hidden={!hasPendingRestart}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            className="plugins-apply-count"
                            onClick={() => setShowPending(true)}
                        >
                            <span role="status">
                                {t("plugins.pendingCount", { count: pendingRestartCount })}
                            </span>
                        </Button>
                        <RestartButton
                            size="sm"
                            label={t("plugins.restartNow")}
                            restartingLabel={t("plugins.restarting")}
                            restarting={restarting}
                            disabled={!hasPendingRestart || Boolean(saving)}
                            onClick={() =>
                                props.hasRunningTasks ? setConfirmRestart(true) : onRestart()
                            }
                        />
                    </div>
                }
            />

            <div className="pane-config-hint">
                <span className="plugins-config-hint-label">taco.json</span>
                <span>{t("plugins.configHint")}</span>
            </div>

            {showPending && (
                <PendingRestartDialog
                    pending={status?.pendingRestart}
                    details={pendingDetails(status, props.savedToggle)}
                    legacyPending={props.legacyPending}
                    onClose={() => setShowPending(false)}
                />
            )}

            {confirmRestart && (
                <Modal
                    open
                    title={t("plugins.restartNow")}
                    description={t("plugins.restartRunningTasks")}
                    onClose={() => setConfirmRestart(false)}
                    actions={
                        <>
                            <Button variant="ghost" onClick={() => setConfirmRestart(false)}>
                                {t("session.cancel")}
                            </Button>
                            <Button
                                variant="primary"
                                onClick={() => {
                                    setConfirmRestart(false);
                                    if (hasPendingRestart) onRestart();
                                }}
                            >
                                {t("plugins.restartNow")}
                            </Button>
                        </>
                    }
                />
            )}

            {error && (
                <div className="error-banner" role="alert">
                    {error}
                </div>
            )}
            {loading && !status && <div className="pane-loading">{t("plugins.loading")}</div>}

            {status && (
                <div className="plugins-sections">
                    <PluginSection
                        title={t("plugins.sectionEnabled")}
                        empty={status.loaded.length === 0}
                        emptyText={t("plugins.emptyEnabled")}
                    >
                        {status.loaded.map((e) => (
                            <EnabledCard
                                key={e.name}
                                settings={props.settings}
                                entry={e}
                                activation={status.workspace?.entries.find(
                                    (item) => item.name === e.name,
                                )}
                                sessionFailures={status.workspace?.sessionFailures?.filter(
                                    (failure) => failure.name === e.name,
                                )}
                                control={controlFor(e.name, true)}
                                permLabel={(p) => t(PERM_LABEL_KEY[p])}
                                t={t}
                            />
                        ))}
                    </PluginSection>

                    <PluginSection
                        title={t("plugins.sectionDisabled")}
                        empty={status.disabled.length === 0}
                        emptyText={t("plugins.emptyDisabled")}
                    >
                        {status.disabled.map((name) => (
                            <DisabledCard
                                key={name}
                                settings={props.settings}
                                name={name}
                                entry={status.disabledEntries?.find((entry) => entry.name === name)}
                                control={controlFor(name, false)}
                            />
                        ))}
                    </PluginSection>

                    <PluginSection
                        title={t("plugins.sectionFailed")}
                        empty={status.failed.length === 0}
                        emptyText={t("plugins.emptyFailed")}
                    >
                        {status.failed.map((f) => (
                            <div
                                key={`${f.name}:${f.stage ?? "load"}`}
                                className="pane-card plugins-card-failed"
                            >
                                <div className="pane-card-header">
                                    <span className="pane-card-name">{f.name}</span>
                                    {status.pendingRestart?.failed?.includes(f.name) && (
                                        <span className="plugins-perm-chip">
                                            {t("plugins.pendingLoad")}
                                        </span>
                                    )}
                                </div>
                                <p className="plugins-card-reason">
                                    {t("plugins.failedReason", { reason: f.reason })}
                                </p>
                                {f.configSchema && (
                                    <PluginConfigureButton entry={f} settings={props.settings} />
                                )}
                            </div>
                        ))}
                    </PluginSection>

                    <PluginSection
                        title={t("plugins.sectionUnauthorized")}
                        empty={status.unauthorized.length === 0}
                        emptyText={t("plugins.emptyUnauthorized")}
                    >
                        {status.unauthorized.map((u) => (
                            <div
                                key={`${u.name}:${u.method}`}
                                className="pane-card plugins-card-unauthorized"
                            >
                                <div className="pane-card-header">
                                    <span className="pane-card-name">{u.name}</span>
                                </div>
                                <p className="plugins-card-reason">
                                    {t("plugins.unauthorizedMethod", { method: u.method })}
                                </p>
                            </div>
                        ))}
                    </PluginSection>
                </div>
            )}
        </div>
    );
}

/**
 * The saved changes that wait for a restart, and why each one waits.
 *
 * A separate dialog rather than an expanded panel: the panel's cards share
 * one grid, and an inline list would change their heights.
 */
function PendingRestartDialog(props: {
    pending?: ExtensionsStatusResult["pendingRestart"];
    /** The pending changes with an unsaved toggle applied. */
    details?: ExtensionPendingRestartDetail[];
    /** Names tracked locally when the sidecar predates pendingRestart. */
    legacyPending?: ReadonlyMap<string, boolean>;
    onClose: () => void;
}): ReactElement {
    const { t } = useT();
    const entries = pendingEntries(props.pending, props.details, props.legacyPending);
    return (
        <Modal
            open
            title={t("plugins.pendingTitle")}
            description={t("plugins.pendingDescription")}
            onClose={props.onClose}
            actions={
                <Button variant="primary" onClick={props.onClose}>
                    {t("plugins.closeDetails")}
                </Button>
            }
        >
            {entries.length === 0 ? (
                <p className="pane-empty">{t("plugins.pendingEmpty")}</p>
            ) : (
                <ul className="plugins-pending-list">
                    {entries.map((entry) => (
                        <li key={entry.name} className="plugins-pending-item">
                            <span className="plugins-pending-name">{entry.name}</span>
                            <span className="plugins-pending-reasons">
                                {entry.reasons.map((reason) => (
                                    <span key={reason} className="plugins-perm-chip">
                                        {t(RESTART_REASON_KEY[reason])}
                                    </span>
                                ))}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </Modal>
    );
}

/**
 * One row per plugin.
 *
 * A current sidecar sends reasons. An older one sends only the name arrays,
 * and the same plugin can sit in more than one of them. A sidecar that omits
 * the field entirely leaves the names in the local toggle map.
 */
function pendingEntries(
    pending: ExtensionsStatusResult["pendingRestart"] | undefined,
    details: ExtensionPendingRestartDetail[] | undefined,
    legacyPending: ReadonlyMap<string, boolean> | undefined,
): Array<{ name: string; reasons: ExtensionPendingRestartReason[] }> {
    // An empty list is an answer: the sidecar explained the changes, or the
    // view dropped the last reason. Only a missing field means "no reasons".
    if (details) {
        return details.map((detail) => ({ name: detail.name, reasons: detail.reasons }));
    }
    const byName = new Map<string, Set<ExtensionPendingRestartReason>>();
    const add = (name: string, reason: ExtensionPendingRestartReason): void => {
        const reasons = byName.get(name) ?? new Set<ExtensionPendingRestartReason>();
        reasons.add(reason);
        byName.set(name, reasons);
    };
    for (const name of pending?.loadedButDisabled ?? []) add(name, "disable");
    for (const name of pending?.disabledButEnabled ?? []) add(name, "enable");
    for (const name of pending?.failed ?? []) add(name, "loadFailure");
    for (const name of pending?.configuration ?? []) add(name, "configuration");
    if (byName.size > 0) {
        return [...byName].map(([name, reasons]) => ({ name, reasons: [...reasons] }));
    }
    return [...(legacyPending ?? [])].map(([name, disabled]) => ({
        name,
        reasons: [disabled ? "disable" : "enable"],
    }));
}

function PluginSection(props: {
    title: string;
    empty: boolean;
    emptyText: string;
    children: React.ReactNode;
}): ReactElement {
    return (
        <section className="plugins-section">
            <h3 className="pane-section-title">{props.title}</h3>
            {props.empty ? (
                <p className="pane-empty">{props.emptyText}</p>
            ) : (
                <div className="plugins-grid">{props.children}</div>
            )}
        </section>
    );
}

function DisabledCard(props: {
    settings?: PluginSettingsAccess;
    name: string;
    entry?: ExtensionsStatusResult["disabledEntries"][number];
    control: ToggleControl;
}): ReactElement {
    const { name, entry, control } = props;
    const { t } = useT();
    return (
        <div className="pane-card plugins-card-disabled">
            <div className="pane-card-header">
                <span className="pane-card-name">{name}</span>
                {entry?.version && <span className="pane-card-version">v{entry.version}</span>}
                {entry?.configSchema && (
                    <span className="plugins-perm-chip">{t("plugins.configSchema")}</span>
                )}
                <PluginSwitch {...control} />
            </div>
            <PluginToggleStatus {...control} />
            {entry?.configSchema && (
                <PluginConfigureButton entry={{ ...entry, name }} settings={props.settings} />
            )}
        </div>
    );
}

function EnabledCard(props: {
    settings?: PluginSettingsAccess;
    entry: ExtensionStatusEntry;
    activation?: ExtensionWorkspaceStatus;
    sessionFailures?: readonly ExtensionSessionFailure[];
    control: ToggleControl;
    permLabel: (p: ExtensionPermission) => string;
    t: ReturnType<typeof useT>["t"];
}): ReactElement {
    const { entry, activation, sessionFailures, control, permLabel, t } = props;
    const isBuiltin = entry.source === "builtin";
    return (
        <div className="pane-card">
            <div className="pane-card-header">
                <span className="pane-card-name">{entry.name}</span>
                <span className="pane-card-version">v{entry.version}</span>
                <span className="plugins-card-source">
                    {isBuiltin ? t("plugins.sourceBuiltin") : t("plugins.sourceExternal")}
                </span>
                {entry.configSchema && (
                    <span className="plugins-perm-chip">{t("plugins.configSchema")}</span>
                )}
                <PluginSwitch {...control} />
            </div>
            <PluginToggleStatus {...control} />
            <p
                className="pane-card-desc plugins-card-desc"
                title={entry.description ?? t("plugins.noDescription")}
            >
                {entry.description ?? t("plugins.noDescription")}
            </p>
            {entry.whenToUse && (
                <p
                    className="plugins-card-when"
                    title={`${t("plugins.whenToUsePrefix")}${entry.whenToUse}`}
                >
                    {t("plugins.whenToUsePrefix")}
                    {entry.whenToUse}
                </p>
            )}
            {entry.permissions.length > 0 && (
                <div className="plugins-perm-chips">
                    {entry.permissions.map((p) => (
                        <span key={p} className="plugins-perm-chip" title={permLabel(p)}>
                            {p}
                        </span>
                    ))}
                </div>
            )}
            {entry.tags && entry.tags.length > 0 && (
                <div className="plugins-perm-chips">
                    {entry.tags.map((tag) => (
                        <span key={tag} className="plugins-perm-chip">
                            &lt;{tag}&gt;
                        </span>
                    ))}
                </div>
            )}
            <PluginContributions
                entry={entry}
                activation={activation}
                sessionFailures={sessionFailures}
                t={t}
                settings={props.settings}
            />
        </div>
    );
}

type ToggleControl = {
    name: string;
    runningEnabled: boolean;
    enabled: boolean;
    saving: boolean;
    locked: boolean;
    runScoped: boolean;
    error: string | undefined;
    change: (enabled: boolean) => void;
};

function PluginSwitch({ name, enabled, locked, change }: ToggleControl) {
    const { t } = useT();
    return (
        <Switch
            checked={enabled}
            disabled={locked}
            onChange={change}
            label={t("plugins.toggleLabel", { name })}
        />
    );
}

function PluginToggleStatus({ runningEnabled, enabled, saving, error, runScoped }: ToggleControl) {
    const { t } = useT();
    const pending = runningEnabled !== enabled;
    const text = error
        ? t("plugins.toggleError", { reason: error })
        : saving
          ? t("plugins.toggleSaving")
          : runScoped
            ? t("plugins.runScopedToggle")
            : pending
              ? t(enabled ? "plugins.pendingEnable" : "plugins.pendingDisable")
              : undefined;
    return (
        <div
            className="plugins-toggle-status"
            data-tone={error ? "error" : pending && !runScoped ? "pending" : undefined}
            role={error ? "alert" : "status"}
            title={text}
        >
            {text}
        </div>
    );
}

function PluginConfigureButton({
    entry,
    settings,
}: {
    entry: { name: string; configSchema?: Record<string, unknown> };
    settings?: PluginSettingsAccess;
}) {
    const [open, setOpen] = useState(false);
    const { t } = useT();
    return (
        <>
            <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
                {t("plugins.showRegistrations")}
            </Button>
            {open && (
                <PluginSettingsDialog entry={entry} {...settings} onClose={() => setOpen(false)} />
            )}
        </>
    );
}
