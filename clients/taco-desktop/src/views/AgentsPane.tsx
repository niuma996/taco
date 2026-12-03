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
} from "@taco-ai/protocol";
import { type ReactElement, useMemo, useState } from "react";
import { AssistantMarkdown } from "../components/AssistantMarkdown";
import { AddAgentMenu } from "../components/agents/AddAgentMenu";
import { AgentForm, type AgentFormValue, defaultMaxTurns } from "../components/agents/AgentForm";
import { CodexRuntimeNotice } from "../components/agents/CodexRuntimeNotice";
import { ConfirmModal } from "../components/ConfirmModal";
import { PaneHeader } from "../components/PaneHeader";
import { Button } from "../components/ui/Button";
import type { AgentSaveInput } from "../hooks/useAgentsPane";
import { useT } from "../i18n/useI18n";
import { editorLocation, entryLayer } from "../lib/configurationScope";

export interface AgentsPaneProps {
    agents: AgentEntry[];
    globalAgentTypes?: string[];
    /** Direct-layer views fix writes to that layer; aggregate views hide creation. */
    editorScope?: AgentScope;
    error: string | null;
    selectedAgentType: string | null;
    onSelect: (agentType: string) => void;
    content: AgentsContentResult | null;
    contentLoading: boolean;
    contentError: string | null;
    saving: boolean;
    /** False for IM conversations: they have no project directory to hold a workspace-scoped agent. */
    hasProjectDir: boolean;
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
        previousScope?: AgentScope,
        previousDir?: string,
    ) => Promise<void>;
    onDeleteAgent: (agentType: string, scope?: AgentScope, dir?: string) => Promise<void>;
}

export function AgentsPane({
    agents,
    globalAgentTypes,
    editorScope,
    error,
    selectedAgentType,
    onSelect,
    content,
    contentLoading,
    contentError,
    saving,
    hasProjectDir,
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
    const selected = selectedAgentType ?? filtered[0]?.agentType ?? null;
    const selectedAgent = agents.find((a) => a.agentType === selected) ?? null;
    const selectedEditable = selectedAgent?.editable === true;
    const listedLayer = entryLayer(selectedAgent ?? undefined);
    const listedLocation = editorLocation(listedLayer);
    const editLocation =
        content?.editable && content.agentType === selectedAgent?.agentType
            ? editorLocation(content.layer ?? listedLayer)
            : undefined;

    const saveForm = async (value: AgentFormValue) => {
        setFormError(null);
        const original = formOpen && formOpen.mode === "edit" ? formOpen.existing : undefined;
        try {
            await onSaveAgent(value, original?.agentType, original?.scope, original?.dir);
            setFormOpen(false);
        } catch (e) {
            setFormError(e instanceof Error ? e.message : String(e));
        }
    };

    const confirmDeleteSelected = async () => {
        if (!selectedAgent) return;
        setActionError(null);
        try {
            await onDeleteAgent(
                selectedAgent.agentType,
                listedLocation?.scope,
                listedLocation?.dir,
            );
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
                            onPick={(runtime) => {
                                setFormError(null);
                                if (runtime === "codex") onRefreshCodexRuntime();
                                setFormOpen({ mode: "new", runtime });
                            }}
                        />
                    )}
                </PaneHeader>
                {error && (
                    <div className="error-banner" role="alert">
                        {error}
                    </div>
                )}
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
                        <div className="ui-empty">
                            {query ? t("pane.noMatch") : t("activity.noAgents")}
                        </div>
                    ) : (
                        <div className="agents-card-grid catalog-grid">
                            {filtered.map((a) => {
                                const ref = entryLayer(a);
                                const dir =
                                    ref?.layer === "associated" ? ref.associatedDir : undefined;
                                return (
                                    <button
                                        key={a.agentType}
                                        type="button"
                                        className={`agents-list-item${selected === a.agentType ? " active" : ""}`}
                                        onClick={() => onSelect(a.agentType)}
                                    >
                                        <span className="agents-list-item-name">{a.agentType}</span>
                                        {a.description && (
                                            <span className="agents-list-item-description">
                                                {a.description}
                                            </span>
                                        )}
                                        <span className="agents-list-item-meta">
                                            <span className="agents-list-item-source">
                                                {a.runtime === "claude-code"
                                                    ? t("agents.runtimeCc")
                                                    : a.runtime === "codex"
                                                      ? t("agents.runtimeCodex")
                                                      : a.source}
                                            </span>
                                            {ref && ref.layer !== "builtin" && (
                                                <span className="agents-list-item-source">
                                                    {t(`configScope.${ref.layer}`)}
                                                </span>
                                            )}
                                            {dir && (
                                                <span
                                                    className="agents-list-item-source"
                                                    title={dir}
                                                >
                                                    {dir}
                                                </span>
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
                    <>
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
                                                        ...editLocation,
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
                                <span className="agents-detail-tag">
                                    {selectedAgent.runtime === "claude-code"
                                        ? t("agents.runtimeCc")
                                        : selectedAgent.runtime === "codex"
                                          ? t("agents.runtimeCodex")
                                          : t("agents.runtimeStandard")}
                                </span>
                                <span className="agents-detail-tag">
                                    {listedLocation !== undefined
                                        ? t(`agents.scope.${listedLocation.scope}`)
                                        : selectedAgent.source}
                                </span>
                                {selectedAgent.runtime === "claude-code" &&
                                    content?.agentType === selectedAgent.agentType && (
                                        <span className="agents-detail-tag">
                                            {t(
                                                `agents.form.ccMode.${content.permissionMode ?? "auto"}`,
                                            )}
                                        </span>
                                    )}
                                {content?.agentType === selectedAgent.agentType &&
                                    content.maxTurns !== undefined && (
                                        <span className="agents-detail-tag">
                                            {t("agents.form.maxTurns")} {content.maxTurns}
                                        </span>
                                    )}
                                {content?.agentType === selectedAgent.agentType &&
                                    content.timeoutMinutes !== undefined && (
                                        <span className="agents-detail-tag">
                                            {t("agents.form.timeoutMinutes")}{" "}
                                            {content.timeoutMinutes}
                                        </span>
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
                                    className="agents-detail-content"
                                    text={content.systemPrompt}
                                />
                            )
                        ) : null}
                    </>
                ) : (
                    <div className="agents-empty">{t("activity.selectAgentPrompt")}</div>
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
