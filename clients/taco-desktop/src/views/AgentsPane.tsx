/**
 * AgentsPane — full-screen sub-agent view (4th sidebar entry).
 *
 * Left: list (agentType + source) with a "new agent" action; right: detail
 * (description, whenToUse, rendered systemPrompt) with edit/delete for
 * user agents that live in a directory the editor owns (global or workspace).
 * Data fetching and mutations live in useAgentsPane (ConfigurationAgentsController).
 */

import type {
    AgentEntry,
    AgentRuntime,
    AgentScope,
    AgentsContentResult,
    AgentsRuntimeStatusResult,
    EditableLayerRef,
} from "@taco-ai/protocol";
import { type ReactElement, useMemo, useState } from "react";
import { AssistantMarkdown } from "../components/AssistantMarkdown";
import { AddAgentMenu } from "../components/agents/AddAgentMenu";
import { AgentForm, type AgentFormValue, defaultMaxTurns } from "../components/agents/AgentForm";
import { CodexRuntimeNotice } from "../components/agents/CodexRuntimeNotice";
import { ConfirmModal } from "../components/ConfirmModal";
import {
    CatalogDetailMetadata,
    ShadowedBadge,
} from "../components/configuration/CatalogDetailMetadata";
import { CatalogLayerBadge } from "../components/configuration/CatalogLayerBadge";
import { PaneHeader } from "../components/PaneHeader";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { EmptyState } from "../components/ui/EmptyState";
import type { AgentSaveInput } from "../hooks/useAgentsPane";
import { useT } from "../i18n/useI18n";
import { catalogEntryKey, editableLayer, entryLayer } from "../lib/configurationScope";

export interface AgentsPaneProps {
    agents: AgentEntry[];
    globalAgentTypes?: string[];
    /** Direct-layer views fix writes to that layer; aggregate views hide creation. */
    editorScope?: AgentScope;
    /** Switches the pane to the global layer when ACP is picked outside it. */
    onGoToGlobalConfig?: () => void;
    error: string | null;
    selectedAgentType: string | null;
    selectedAgentKey?: string | null;
    onSelect: (agentType: string, key?: string) => void;
    content: AgentsContentResult | null;
    contentLoading: boolean;
    contentError: string | null;
    saving: boolean;
    /** False for IM conversations: they have no project directory to hold a workspace-scoped agent. */
    hasProjectDir: boolean;
    /** True when viewing an IM conversation's workspace scope (creation disabled). */
    imWorkspaceBlocked?: boolean;
    /** Main checkout used as the read-only fallback for a linked worktree. */
    worktreeFallbackPath?: string;
    /** Directories a Claude Code agent may run in; the first is the default. */
    cwdChoices: ReadonlyArray<string>;
    /** The associated directories the user granted the `agents` layer to. */
    associatedDirs?: ReadonlyArray<string>;
    codexRuntimeStatus?: AgentsRuntimeStatusResult | null;
    codexStatusLoading?: boolean;
    codexInstalling?: boolean;
    codexInstallError?: string | null;
    onRefreshCodexRuntime?: () => void;
    onInstallCodex?: () => void;
    onSaveAgent: (
        input: AgentSaveInput,
        previousAgentType?: string,
        previousLayer?: EditableLayerRef,
    ) => Promise<void>;
    onDeleteAgent: (agentType: string, layer?: EditableLayerRef) => Promise<void>;
}

export function AgentsPane({
    agents,
    globalAgentTypes,
    editorScope,
    onGoToGlobalConfig,
    error,
    selectedAgentType,
    selectedAgentKey,
    onSelect,
    content,
    contentLoading,
    contentError,
    saving,
    hasProjectDir,
    imWorkspaceBlocked = false,
    worktreeFallbackPath,
    cwdChoices,
    associatedDirs,
    codexRuntimeStatus = null,
    codexStatusLoading = false,
    codexInstalling = false,
    codexInstallError = null,
    onRefreshCodexRuntime = () => {},
    onInstallCodex = () => {},
    onSaveAgent,
    onDeleteAgent,
}: AgentsPaneProps): ReactElement {
    const { t } = useT();
    const [query, setQuery] = useState("");
    // Keep the original editor target even if the effective catalog changes while editing.
    const [formOpen, setFormOpen] = useState<
        false | { mode: "new"; runtime: AgentRuntime } | { mode: "edit"; existing: AgentFormValue }
    >(false);
    const [formError, setFormError] = useState<string | null>(null);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);

    // Case-insensitive filter over agentType + description; every
    // whitespace-separated term must match.
    const filtered = useMemo(() => {
        const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (terms.length === 0) return agents;
        return agents.filter((a) => {
            const haystack = `${a.agentType} ${a.description ?? ""}`.toLowerCase();
            return terms.every((term) => haystack.includes(term));
        });
    }, [agents, query]);
    const selectedAgent = selectedAgentKey
        ? (agents.find((agent) => catalogEntryKey(agent, agent.agentType) === selectedAgentKey) ??
          filtered[0] ??
          null)
        : (agents.find((agent) => agent.agentType === selectedAgentType) ?? filtered[0] ?? null);
    const selectedEditable = selectedAgent?.editable === true;
    const listedLayer = entryLayer(selectedAgent ?? undefined);
    const listedLocation = editableLayer(listedLayer);
    const editLocation =
        content?.editable && content.agentType === selectedAgent?.agentType
            ? editableLayer(content.layer ?? listedLayer)
            : undefined;

    const saveForm = async (value: AgentFormValue) => {
        setFormError(null);
        const original = formOpen && formOpen.mode === "edit" ? formOpen.existing : undefined;
        try {
            await onSaveAgent(value, original?.agentType, original?.layer);
            setFormOpen(false);
        } catch (e) {
            setFormError(e instanceof Error ? e.message : String(e));
        }
    };

    const confirmDeleteSelected = async () => {
        if (!selectedAgent) return;
        setActionError(null);
        try {
            await onDeleteAgent(selectedAgent.agentType, listedLocation);
            setConfirmDelete(false);
        } catch (e) {
            setActionError(e instanceof Error ? e.message : String(e));
        }
    };

    return (
        <div className="agents-pane catalog-pane">
            <div className="agents-list catalog-list">
                <PaneHeader
                    title={t("activity.agents")}
                    count={agents.length}
                    shownCount={filtered.length}
                    query={query}
                    onQueryChange={setQuery}
                >
                    {editorScope && (
                        <AddAgentMenu
                            allowAcp={editorScope === "global"}
                            onGoToGlobalConfig={onGoToGlobalConfig}
                            onPick={(runtime) => {
                                setFormError(null);
                                if (runtime === "codex") onRefreshCodexRuntime();
                                setFormOpen({ mode: "new", runtime });
                            }}
                        />
                    )}
                </PaneHeader>
                {imWorkspaceBlocked && (
                    <Callout tone="warn">{t("configModal.agentsImWorkspaceNotice")}</Callout>
                )}
                {worktreeFallbackPath && (
                    <Callout tone="info">
                        {t("configModal.worktreeFallbackNotice", { path: worktreeFallbackPath })}
                    </Callout>
                )}
                {error && <Callout tone="danger">{error}</Callout>}
                {agents.some((agent) => agent.runtime === "codex") &&
                    selectedAgent?.runtime !== "codex" &&
                    (codexStatusLoading ||
                        codexInstallError != null ||
                        codexRuntimeStatus == null ||
                        !codexRuntimeStatus.installed ||
                        codexRuntimeStatus.auth !== "signed-in" ||
                        codexRuntimeStatus.installer === "missing") && (
                        <CodexRuntimeNotice
                            status={codexRuntimeStatus}
                            loading={codexStatusLoading}
                            installing={codexInstalling}
                            error={codexInstallError}
                            onInstall={onInstallCodex}
                            onRefresh={onRefreshCodexRuntime}
                        />
                    )}
                <div className="agents-list-body">
                    {filtered.length === 0 ? (
                        <EmptyState title={query ? t("pane.noMatch") : t("activity.noAgents")} />
                    ) : (
                        <div className="agents-card-grid catalog-grid">
                            {filtered.map((a) => {
                                const key = catalogEntryKey(a, a.agentType);
                                const ref = entryLayer(a);
                                const dir =
                                    ref?.layer === "associated" ? ref.associatedDir : undefined;
                                const isActive = selectedAgent === a;
                                return (
                                    <button
                                        key={key}
                                        type="button"
                                        className={`ui-list-row agents-list-item${isActive ? " active is-active" : ""}${a.shadowed ? " ui-list-row--shadowed" : ""}`}
                                        aria-current={isActive ? "true" : undefined}
                                        onClick={() => onSelect(a.agentType, key)}
                                    >
                                        <span className="ui-list-row__head">
                                            <span
                                                className="ui-list-row__name agents-list-item-name"
                                                title={a.agentType}
                                            >
                                                {a.agentType}
                                            </span>
                                            {a.shadowed && (
                                                <ShadowedBadge shadowedBy={a.shadowedBy} />
                                            )}
                                        </span>
                                        {a.description && (
                                            <span className="ui-list-row__desc agents-list-item-description">
                                                {a.description}
                                            </span>
                                        )}
                                        <span className="ui-list-row__meta agents-list-item-meta">
                                            <Badge tone="neutral" size="xs">
                                                {a.runtime === "claude-code"
                                                    ? t("agents.runtimeCc")
                                                    : a.runtime === "codex"
                                                      ? t("agents.runtimeCodex")
                                                      : a.runtime === "acp"
                                                        ? t("agents.runtimeAcp")
                                                        : t("agents.runtimeStandard")}
                                            </Badge>
                                            <CatalogLayerBadge layer={ref} />
                                            {dir && (
                                                <Badge tone="inherit" size="xs" title={dir}>
                                                    {dir}
                                                </Badge>
                                            )}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
            <div className="agents-detail catalog-detail">
                {selectedAgent ? (
                    <div className="ui-detail-card">
                        <div className="agents-detail-header">
                            <div className="agents-detail-title-row">
                                <h2 className="agents-detail-name">{selectedAgent.agentType}</h2>
                                {selectedEditable && (
                                    <div className="agents-detail-actions">
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            disabled={
                                                saving ||
                                                contentLoading ||
                                                !!contentError ||
                                                !editLocation
                                            }
                                            onClick={() => {
                                                if (!content || !editLocation) return;
                                                setFormError(null);
                                                if (content.runtime === "codex") {
                                                    onRefreshCodexRuntime();
                                                }
                                                setFormOpen({
                                                    mode: "edit",
                                                    existing: {
                                                        layer: editLocation,
                                                        agentType: content.agentType,
                                                        description: content.description,
                                                        whenToUse: content.whenToUse,
                                                        runtime: content.runtime ?? "standard",
                                                        maxTurns:
                                                            content.maxTurns ?? defaultMaxTurns(),
                                                        timeoutMinutes: content.timeoutMinutes,
                                                        systemPrompt: content.systemPrompt,
                                                        tools: content.tools,
                                                        permissionMode: content.permissionMode,
                                                        cwd: content.cwd,
                                                        codex: content.codex,
                                                        acp: content.acp,
                                                    },
                                                });
                                            }}
                                        >
                                            {t("agents.edit")}
                                        </Button>
                                        <Button
                                            variant="danger"
                                            size="sm"
                                            disabled={saving}
                                            onClick={() => {
                                                setActionError(null);
                                                setConfirmDelete(true);
                                            }}
                                        >
                                            {t("agents.delete")}
                                        </Button>
                                    </div>
                                )}
                            </div>
                            <div className="agents-detail-meta">
                                <Badge tone="neutral" size="xs">
                                    {selectedAgent.runtime === "claude-code"
                                        ? t("agents.runtimeCc")
                                        : selectedAgent.runtime === "codex"
                                          ? t("agents.runtimeCodex")
                                          : selectedAgent.runtime === "acp"
                                            ? t("agents.runtimeAcp")
                                            : t("agents.runtimeStandard")}
                                </Badge>
                                <Badge
                                    tone={
                                        listedLayer?.layer === "associated" ? "inherit" : "accent"
                                    }
                                    size="xs"
                                >
                                    {listedLayer === undefined
                                        ? t("configScope.compat")
                                        : listedLayer.layer === "builtin"
                                          ? t("configScope.builtin")
                                          : t(`agents.scope.${listedLayer.layer}`)}
                                </Badge>
                                {selectedAgent.shadowed && (
                                    <ShadowedBadge shadowedBy={selectedAgent.shadowedBy} />
                                )}
                                {selectedAgent.runtime === "claude-code" &&
                                    content?.agentType === selectedAgent.agentType && (
                                        <Badge tone="info" size="xs">
                                            {t(
                                                `agents.form.ccMode.${content.permissionMode ?? "auto"}`,
                                            )}
                                        </Badge>
                                    )}
                                {selectedAgent.runtime === "acp" &&
                                    content?.agentType === selectedAgent.agentType &&
                                    content.acp && (
                                        <>
                                            <Badge tone="info" size="xs">
                                                {content.acp.command}
                                            </Badge>
                                            {content.acp.model && (
                                                <Badge tone="neutral" size="xs">
                                                    {content.acp.model}
                                                </Badge>
                                            )}
                                            {content.acp.permissions && (
                                                <Badge tone="neutral" size="xs">
                                                    {content.acp.permissions}
                                                </Badge>
                                            )}
                                        </>
                                    )}
                                {selectedAgent.runtime !== "acp" &&
                                    selectedAgent.runtime !== "codex" &&
                                    content?.agentType === selectedAgent.agentType &&
                                    content.maxTurns !== undefined && (
                                        <Badge tone="neutral" size="xs" tabular>
                                            {t("agents.form.maxTurns")} {content.maxTurns}
                                        </Badge>
                                    )}
                                {content?.agentType === selectedAgent.agentType &&
                                    content.timeoutMinutes !== undefined && (
                                        <Badge tone="neutral" size="xs" tabular>
                                            {t("agents.form.timeoutMinutes")}{" "}
                                            {content.timeoutMinutes}
                                        </Badge>
                                    )}
                            </div>
                            {selectedAgent.runtime === "codex" && (
                                <CodexRuntimeNotice
                                    status={codexRuntimeStatus}
                                    loading={codexStatusLoading}
                                    installing={codexInstalling}
                                    error={codexInstallError}
                                    onInstall={onInstallCodex}
                                    onRefresh={onRefreshCodexRuntime}
                                />
                            )}
                            <p className="agents-detail-description">{selectedAgent.description}</p>
                            {selectedAgent.whenToUse && (
                                <p className="agents-detail-when-to-use">
                                    {selectedAgent.whenToUse}
                                </p>
                            )}
                        </div>
                        <CatalogDetailMetadata
                            layer={listedLayer}
                            filePath={selectedAgent.filePath}
                            shadowedBy={selectedAgent.shadowedBy}
                        />
                        <div className="agents-detail-content-label">
                            {t("activity.systemPromptLabel")}
                        </div>
                        {contentLoading ? (
                            <p className="agents-detail-loading">{t("activity.loading")}</p>
                        ) : contentError ? (
                            <p className="agents-detail-content-error" role="alert">
                                {contentError}
                            </p>
                        ) : content ? (
                            content.systemPrompt.trim() === "" ? (
                                <p className="agents-detail-content-empty">
                                    {t("agents.detailNoPrompt")}
                                </p>
                            ) : (
                                <AssistantMarkdown
                                    className="agents-detail-content ui-code-preview"
                                    text={content.systemPrompt}
                                />
                            )
                        ) : null}
                    </div>
                ) : (
                    <EmptyState title={t("activity.selectAgentPrompt")} />
                )}
            </div>
            {formOpen !== false && (
                <AgentForm
                    runtime={formOpen.mode === "new" ? formOpen.runtime : formOpen.existing.runtime}
                    existing={formOpen.mode === "edit" ? formOpen.existing : undefined}
                    saving={saving}
                    hasProjectDir={hasProjectDir}
                    fixedScope={editorScope}
                    cwdChoices={cwdChoices}
                    associatedDirs={associatedDirs}
                    codexRuntimeStatus={codexRuntimeStatus}
                    codexStatusLoading={codexStatusLoading}
                    codexInstalling={codexInstalling}
                    codexInstallError={codexInstallError}
                    onInstallCodex={onInstallCodex}
                    onRefreshCodexRuntime={onRefreshCodexRuntime}
                    shadowedTypes={
                        globalAgentTypes ??
                        agents
                            .filter((a) => entryLayer(a)?.layer === "global")
                            .map((a) => a.agentType)
                    }
                    error={formError}
                    onSave={saveForm}
                    onCancel={() => setFormOpen(false)}
                />
            )}
            <ConfirmModal
                open={confirmDelete}
                title={t("agents.deleteTitle")}
                message={t("agents.deleteBody")}
                confirmLabel={t("agents.delete")}
                tone="danger"
                error={actionError}
                busy={saving}
                onConfirm={confirmDeleteSelected}
                onCancel={() => setConfirmDelete(false)}
            />
        </div>
    );
}
