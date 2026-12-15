/**
 * McpSection — MCP server list, health probing, and CRUD operations.
 *
 * Reads the masked mcpServers summary from globalConfig and probes live
 * connectivity via mcp.listServers. Mutations go through the per-entry MCP
 * config RPCs (mcp.createConfig / mcp.updateConfig / mcp.deleteConfig) — never a
 * settings.write of the full array, which would clobber the sensitive fields
 * (command/args/env/headers/url) that settings.get masks. The full single config
 * is fetched via mcp.getConfig only when a user opens the edit form.
 *
 * Caveat — MCP config changes take effect only after a sidecar restart. The
 * runtime candidate set (discoverMcpTools) is built once per workspace at attach
 * time; toggling enabled / editing alwaysLoaded / adding a new server only
 * changes what is on disk. The UI exposes an "Apply & restart" button to make
 * this visible.
 */

import type { McpServerConfig, McpServerConfigView, McpServerView } from "@taco-ai/protocol";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAutoClearError } from "../../hooks/primitives/useAutoClearError.ts";
import { useGlobalConfig } from "../../hooks/primitives/useGlobalConfig.ts";
import { useT } from "../../i18n/useI18n.ts";
import type { TacoClient } from "../../lib/clients/tacoClient.ts";
import { applyGlobalConfig, getGlobalConfig } from "../../lib/globalConfig.ts";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { ContentHeader } from "../ContentHeader.tsx";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { EmptyState } from "../ui/EmptyState";
import { RestartNotice } from "../ui/RestartNotice";
import { SettingsSection } from "../ui/SettingsSection";
import { McpServerCard } from "./McpServerCard.tsx";
import { McpServerForm } from "./McpServerForm.tsx";

export interface McpSectionProps {
    client: TacoClient;
    /** Triggers sidecar disposeAll + re-ensure — same path DebugTab uses. */
    onRestart: () => Promise<void>;
}

type Panel = { kind: "list" } | { kind: "add" } | { kind: "edit"; server: McpServerConfig };

export function McpSection(props: McpSectionProps) {
    const { t } = useT();
    const globalState = useGlobalConfig();

    const [servers, setServers] = useState<McpServerConfigView[]>(
        () => getGlobalConfig().global.mcpServers ?? [],
    );
    const [views, setViews] = useState<Map<string, McpServerView>>(new Map());
    const [refreshing, setRefreshing] = useState(false);
    /** Transient probe errors (RPC failures, not per-server connect failures). */
    const [probeError, setProbeError] = useState<string | null>(null);
    const [restarting, setRestarting] = useState(false);
    const [restartError, setRestartError] = useState<string | null>(null);
    const [restarted, setRestarted] = useState(false);
    const [panel, setPanel] = useState<Panel>({ kind: "list" });
    /** True while *our own* restart is tearing the sidecar down. A probe that
     *  fails in that window is an artifact of the restart, not a real fault. */
    const restartingRef = useRef(false);
    /** Monotonic probe generation. Every refresh() takes the next number and
     *  only the newest generation may write to the UI — a probe issued before
     *  a restart describes the sidecar that restart replaces, so its answer
     *  (or its failure) is stale even when it lands last. */
    const probeGenRef = useRef(0);
    /** A config mutation (create/update/delete) is in flight — disables CRUD. */
    const [mutating, setMutating] = useState(false);
    /** Server id awaiting the shared confirm dialog — deletion is irreversible. */
    const [pendingDelete, setPendingDelete] = useState<string | null>(null);
    const {
        error: mutationError,
        fail: failMutation,
        clearError: clearMutationError,
    } = useAutoClearError();

    // Sync with globalConfig on external changes. applyGlobalConfig replaces
    // `global` with a new object every write, so the reference is not stable —
    // using `globalState.global` as the dep means we re-sync whenever any field
    // changes, which is what we want.
    // biome-ignore lint/correctness/useExhaustiveDependencies: re-sync on any global write
    useEffect(() => {
        setServers(getGlobalConfig().global.mcpServers ?? []);
    }, [globalState.global]);

    // Probe all servers on mount and whenever the server set's membership
    // changes. Re-probing on every cfg mutation (same id, same transport) would
    // be a no-op, so the length is a cheap stand-in for "did the set change".
    const refresh = useCallback(
        async (forceProbe = false) => {
            const gen = ++probeGenRef.current;
            setRefreshing(true);
            setProbeError(null);
            try {
                const result = await props.client.mcpListServers({ forceProbe });
                // A newer probe (or a restart) superseded this one — its
                // answer describes a sidecar that is no longer the live one.
                if (gen !== probeGenRef.current) return;
                const map = new Map<string, McpServerView>();
                for (const v of result.servers) map.set(v.id, v);
                setViews(map);
            } catch (err) {
                // Same staleness rule on the failure path: a probe that dies
                // with the old sidecar must not paint the list red.
                if (gen !== probeGenRef.current) return;
                // A restart we initiated kills the sidecar under the in-flight
                // probe — `mcp.listServers` is process-scoped, so it fails
                // while no workspace is ensured. That is our own doing, not a
                // broken MCP server: stay quiet and let the post-restart
                // probe report the live state.
                if (restartingRef.current) return;
                setProbeError(err instanceof Error ? err.message : String(err));
            } finally {
                // Only the newest probe owns the spinner — an older one
                // finishing must not clear the flag of a probe still running.
                if (gen === probeGenRef.current) setRefreshing(false);
            }
        },
        [props.client],
    );

    // biome-ignore lint/correctness/useExhaustiveDependencies: probe on membership change only
    useEffect(() => {
        if (panel.kind === "list") void refresh();
    }, [panel.kind, servers.length, refresh]);

    /** Update the local list and the global cache so a remount / other settings
     * tab sees the new server set (mutations bypass settings.write). */
    const commitServers = (next: McpServerConfigView[]) => {
        setServers(next);
        applyGlobalConfig({ ...getGlobalConfig().global, mcpServers: next });
    };

    const handleToggle = async (id: string, enabled: boolean) => {
        setRestarted(false);
        setMutating(true);
        try {
            const { server } = await props.client.mcpUpdateConfig({ id, patch: { enabled } });
            commitServers(servers.map((s) => (s.id === id ? server : s)));
        } catch (err) {
            // Toggle/delete don't open a form, so a failed save leaves no retry
            // affordance — swallow to avoid an unhandled rejection. The error
            // banner still surfaces the cause.
            failMutation(err);
        } finally {
            setMutating(false);
        }
    };

    const handleDelete = async (id: string) => {
        setRestarted(false);
        setMutating(true);
        try {
            await props.client.mcpDeleteConfig({ id });
            commitServers(servers.filter((s) => s.id !== id));
        } catch (err) {
            failMutation(err);
        } finally {
            setMutating(false);
        }
    };

    const handleEdit = async (view: McpServerConfigView) => {
        // The list only holds the masked view, so fetch the full entry before
        // opening the form — editing a view directly would strip the sensitive
        // fields on save.
        clearMutationError();
        try {
            const { config } = await props.client.mcpGetConfig({ id: view.id });
            setPanel({ kind: "edit", server: config });
        } catch (err) {
            failMutation(err);
        }
    };

    const handleSave = async (cfg: McpServerConfig) => {
        setRestarted(false);
        setMutating(true);
        try {
            if (panel.kind === "edit") {
                // The form output doubles as the update patch — the server
                // merges field-wise, so fields the form does not surface
                // (e.g. enabled:false) survive.
                const { server } = await props.client.mcpUpdateConfig({ id: cfg.id, patch: cfg });
                commitServers(servers.map((s) => (s.id === cfg.id ? server : s)));
            } else {
                const { server } = await props.client.mcpCreateConfig({ config: cfg });
                commitServers([...servers, server]);
            }
        } catch (err) {
            // Keep the form open with the user's input so they can retry.
            failMutation(err);
            return;
        } finally {
            setMutating(false);
        }
        setPanel({ kind: "list" });
        // Auto-restart so the edit feels atomic; the manual button covers
        // batched edits.
        await applyAndRestart();
    };

    const applyAndRestart = async () => {
        // The sidecar about to die invalidates every probe in flight: their
        // answers describe a process that will no longer exist. Bumping the
        // generation here makes those late replies no-ops — including a
        // failure that lands *after* the post-restart probe succeeded, which
        // would otherwise paint the list red behind a healthy result.
        probeGenRef.current += 1;
        setRefreshing(false);
        restartingRef.current = true;
        setRestarting(true);
        setRestartError(null);
        setRestarted(false);
        try {
            await props.onRestart();
            setRestarted(true);
        } catch (err) {
            setRestartError(err instanceof Error ? err.message : String(err));
            restartingRef.current = false;
            setRestarting(false);
            return;
        }
        restartingRef.current = false;
        setRestarting(false);
        // The probe that ran before the restart died with the old sidecar.
        // Probe the new one so the list reflects the restarted service
        // without the user having to press 刷新状态.
        await refresh();
    };

    const existingIds = servers.map((s) => s.id);

    return (
        <section className="settings-tab">
            <div className="mcp-section-header">
                <ContentHeader
                    title={t("settings.mcpServersTitle")}
                    description={t("settings.mcpServersDesc")}
                    actions={
                        <Button
                            type="button"
                            onClick={() => setPanel({ kind: "add" })}
                            disabled={mutating || restarting}
                        >
                            {t("settings.mcpServerAddBtn")}
                        </Button>
                    }
                />
            </div>

            {probeError && (
                <Callout tone="warn" role="alert">
                    {t("settings.mcpServersProbeError", { error: probeError })}
                </Callout>
            )}
            {restartError && (
                <Callout tone="warn" role="alert">
                    {restartError}
                </Callout>
            )}
            {restarted && servers.length > 0 && (
                <Callout tone="ok">{t("settings.mcpServersRestarted")}</Callout>
            )}

            <SettingsSection
                title={t("settings.mcpServersListTitle")}
                action={
                    <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={(e) => void refresh(e.shiftKey)}
                        disabled={refreshing || mutating || restarting}
                        title={t("settings.mcpServersRefreshHint")}
                    >
                        <RefreshCw
                            size={14}
                            aria-hidden="true"
                            className={refreshing ? "spin" : ""}
                        />
                        {t("settings.mcpServersRefresh")}
                    </Button>
                }
            >
                {servers.length === 0 ? (
                    <EmptyState title={t("settings.mcpServersEmpty")} />
                ) : (
                    servers.map((cfg) => (
                        <McpServerCard
                            key={cfg.id}
                            cfg={cfg}
                            view={views.get(cfg.id)}
                            tools={views.get(cfg.id)?.tools ?? []}
                            disabled={mutating || restarting}
                            onToggle={handleToggle}
                            onEdit={(c) => void handleEdit(c)}
                            onDelete={(id) => setPendingDelete(id)}
                        />
                    ))
                )}
            </SettingsSection>

            <div className="mcp-commit-actions">
                <RestartNotice
                    message={t("settings.mcpServersRestartHint")}
                    restartLabel={t("settings.mcpServersApplyAndRestart")}
                    restartingLabel={t("settings.mcpServersRestarting")}
                    restarting={restarting}
                    disabled={mutating}
                    title={t("settings.mcpServersApplyAndRestartHint")}
                    onRestart={() => void applyAndRestart()}
                />
            </div>

            {panel.kind === "add" && (
                <McpServerForm
                    existingIds={existingIds}
                    saving={mutating || restarting}
                    onSave={(cfg) => void handleSave(cfg)}
                    onCancel={() => setPanel({ kind: "list" })}
                />
            )}
            {panel.kind === "edit" && (
                <McpServerForm
                    existing={panel.server}
                    existingIds={existingIds}
                    saving={mutating || restarting}
                    onSave={(cfg) => void handleSave(cfg)}
                    onCancel={() => setPanel({ kind: "list" })}
                />
            )}

            {mutationError && (
                <Callout tone="warn" role="alert">
                    {mutationError}
                </Callout>
            )}
            <ConfirmModal
                open={pendingDelete !== null}
                title={t("settings.mcpServerDeleteConfirmTitle")}
                message={pendingDelete ?? ""}
                confirmLabel={t("settings.mcpServerDeleteConfirm")}
                cancelLabel={t("settings.mcpServerCancel")}
                tone="danger"
                onConfirm={() => {
                    const id = pendingDelete;
                    setPendingDelete(null);
                    if (id !== null) void handleDelete(id);
                }}
                onCancel={() => setPendingDelete(null)}
            />
        </section>
    );
}
