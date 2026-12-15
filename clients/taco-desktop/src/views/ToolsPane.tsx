/**
 * ToolsPane — tool list panel (shown when mainView = 'tools').
 *
 * Left: searchable tool rows with source, subagent, and loading filters.
 * Right: tool metadata and a wrapping, highlighted JSON schema that fills the
 * remaining detail height. ConfigurationToolsController fetches the data.
 */

import type { ToolEntry } from "@taco-ai/protocol";
import { type KeyboardEvent, useMemo, useState } from "react";

import { HighlightedCode } from "../components/HighlightedCode";
import { PaneHeader } from "../components/PaneHeader";
import { Badge } from "../components/ui/Badge";
import { Callout } from "../components/ui/Callout";
import { EmptyState } from "../components/ui/EmptyState";
import { useT } from "../i18n/useI18n";

export interface ToolsPaneProps {
    tools: ToolEntry[];
    error: string | null;
    onSelect?: (toolName: string) => void;
}

function blockedReasonKey(reason: string | undefined): string {
    switch (reason) {
        case "policy:fs-denied":
            return "configModal.toolsBlockedFsDenied";
        case "policy:fs-read-only":
            return "configModal.toolsBlockedFsReadOnly";
        case "policy:shell-denied":
            return "configModal.toolsBlockedShellDenied";
        case "policy:subagents-denied":
            return "configModal.toolsBlockedSubagentsDenied";
        default:
            return "configModal.toolsBlockedGeneric";
    }
}

function dimensionNoteKey(note: ToolEntry["dimensionNote"]): string | null {
    switch (note) {
        case "workspace-only":
            return "configModal.toolsDimensionWorkspaceOnly";
        case "bot-only":
            return "configModal.toolsDimensionBotOnly";
        case "im-unregistered":
            return "configModal.toolsDimensionImUnregistered";
        default:
            return null;
    }
}

interface SubagentTagProps {
    available: boolean | undefined;
    label: (key: string) => string;
}

function SubagentTag({ available, label }: SubagentTagProps) {
    if (available === undefined) return null;
    return (
        <Badge
            tone={available ? "ok" : "warn"}
            size="xs"
            title={
                available
                    ? label("tools.subagentAvailableHint")
                    : label("tools.subagentUnavailableHint")
            }
        >
            {available ? label("tools.subagentAvailable") : label("tools.subagentUnavailable")}
        </Badge>
    );
}

interface LoadingTagProps {
    loading: ToolEntry["loading"];
    label: (key: string) => string;
}

function LoadingTag({ loading, label }: LoadingTagProps) {
    if (loading === undefined) return null;
    const isAlways = loading === "always";
    return (
        <Badge
            tone={isAlways ? "ok" : "info"}
            size="xs"
            title={isAlways ? label("tools.loadingAlwaysHint") : label("tools.loadingDeferredHint")}
        >
            {isAlways ? label("tools.loadingAlways") : label("tools.loadingDeferred")}
        </Badge>
    );
}

interface CategoryTagProps {
    category: ToolEntry["category"];
    label: (key: string) => string;
}

function categoryTone(category: ToolEntry["category"]): "accent" | "inherit" | "info" | "neutral" {
    if (category === "builtin") return "accent";
    if (category === "external") return "inherit";
    if (category === "mcp") return "info";
    return "neutral";
}

function categoryLabelKey(category: ToolEntry["category"]): string {
    if (category === "builtin") return "tools.categoryBuiltin";
    if (category === "external") return "tools.categoryExtension";
    if (category === "mcp") return "tools.categoryMcp";
    return "tools.categorySession";
}

function CategoryTag({ category, label }: CategoryTagProps) {
    return (
        <Badge tone={categoryTone(category)} size="xs">
            {label(categoryLabelKey(category))}
        </Badge>
    );
}

type SourceFilter = "all" | ToolEntry["category"];
type TriFilter = "all" | "yes" | "no";
type LoadingFilter = "all" | "always" | "deferred";

function FilterChips<T extends string>({
    label,
    value,
    onChange,
    options,
}: {
    label: string;
    value: T;
    onChange: (value: T) => void;
    options: ReadonlyArray<{ value: T; label: string }>;
}) {
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const step =
            event.key === "ArrowRight" || event.key === "ArrowDown"
                ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? -1
                  : 0;
        const currentIndex = options.findIndex((option) => option.value === value);
        const index =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? options.length - 1
                  : step === 0
                    ? -1
                    : (currentIndex + step + options.length) % options.length;
        if (index < 0) return;
        event.preventDefault();
        const next = options[index];
        if (!next) return;
        onChange(next.value);
        event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")[index]?.focus();
    };

    return (
        <div className="tools-filter">
            <span className="tools-filter-label">{label}</span>
            <div
                className="tools-filter-chips"
                role="radiogroup"
                aria-label={label}
                onKeyDown={handleKeyDown}
            >
                {options.map((option) => (
                    // biome-ignore lint/a11y/useSemanticElements: pill buttons follow the memory pane's radio-group pattern with roving focus and arrow navigation
                    <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={value === option.value}
                        tabIndex={value === option.value ? 0 : -1}
                        className="tools-filter-chip"
                        onClick={() => onChange(option.value)}
                    >
                        {option.label}
                    </button>
                ))}
            </div>
        </div>
    );
}

export function ToolsPane({ tools, error, onSelect }: ToolsPaneProps) {
    const { t } = useT();
    // `userPick` tracks the user's explicit selection. When unset (or pointing
    // at a tool no longer in the list) we fall back to the first tool so the
    // detail pane renders immediately on first async fetch, instead of staying
    // on the placeholder.
    const [userPick, setUserPick] = useState<string | null>(null);
    const [query, setQuery] = useState("");
    const [source, setSource] = useState<SourceFilter>("all");
    const [subagent, setSubagent] = useState<TriFilter>("all");
    const [loading, setLoading] = useState<LoadingFilter>("all");

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        return tools.filter((tool) => {
            if (q && !`${tool.name} ${tool.label}`.toLowerCase().includes(q)) return false;
            if (source !== "all" && tool.category !== source) return false;
            // `availableInSubagent === undefined` means the workspace has no
            // agent configuration at all — there's no whitelist to evaluate
            // against. Treat it the same as "explicitly unavailable" so the
            // filter doesn't silently empty the list when no agents are set.
            const reachable = tool.availableInSubagent;
            if (subagent === "yes" && reachable !== true) return false;
            if (subagent === "no" && reachable === true) return false;
            if (loading !== "all" && tool.loading !== loading) return false;
            return true;
        });
    }, [tools, query, source, subagent, loading]);

    const selected = userPick ?? filtered[0]?.name ?? null;
    const selectedTool = tools.find((tool) => tool.name === selected) ?? null;
    const selectTool = (toolName: string) => {
        setUserPick(toolName);
        onSelect?.(toolName);
    };

    return (
        <div className="tools-pane catalog-pane">
            <div className="tools-list catalog-list">
                <PaneHeader
                    title={t("activity.tools")}
                    count={tools.length}
                    shownCount={filtered.length}
                    query={query}
                    onQueryChange={setQuery}
                />
                {error && (
                    <Callout tone="warn" role="alert">
                        {error}
                    </Callout>
                )}
                <div className="tools-list-controls">
                    <div className="tools-filters">
                        <FilterChips
                            label={t("tools.filterSource")}
                            value={source}
                            onChange={setSource}
                            options={[
                                { value: "all", label: t("tools.filterAll") },
                                { value: "builtin", label: t("tools.categoryBuiltin") },
                                { value: "external", label: t("tools.categoryExtension") },
                                { value: "mcp", label: t("tools.categoryMcp") },
                                { value: "session", label: t("tools.categorySession") },
                            ]}
                        />
                        <FilterChips
                            label={t("tools.filterSubagent")}
                            value={subagent}
                            onChange={setSubagent}
                            options={[
                                { value: "all", label: t("tools.filterAll") },
                                { value: "yes", label: t("tools.subagentAvailable") },
                                { value: "no", label: t("tools.subagentUnavailable") },
                            ]}
                        />
                        <FilterChips
                            label={t("tools.filterLoading")}
                            value={loading}
                            onChange={setLoading}
                            options={[
                                { value: "all", label: t("tools.filterAll") },
                                { value: "always", label: t("tools.loadingAlways") },
                                { value: "deferred", label: t("tools.loadingDeferred") },
                            ]}
                        />
                    </div>
                </div>
                <div className="tools-list-body">
                    {filtered.length === 0 ? (
                        <EmptyState title={t("tools.noMatch")} />
                    ) : (
                        <table className="tools-table">
                            <thead>
                                <tr>
                                    <th className="tools-table__col-name">
                                        {t("configModal.toolsColName")}
                                    </th>
                                    <th className="tools-table__col-source">
                                        {t("configModal.toolsColSource")}
                                    </th>
                                    <th className="tools-table__col-status">
                                        {t("configModal.toolsColStatus")}
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {filtered.map((tool) => {
                                    const active = selected === tool.name;
                                    const dimKey = dimensionNoteKey(tool.dimensionNote);
                                    const desc = tool.description || t("tools.noDescription");
                                    return (
                                        <tr
                                            key={tool.name}
                                            className={`tools-row${active ? " is-active" : ""}${tool.blocked ? " tools-row--blocked" : ""}`}
                                            onClick={() => selectTool(tool.name)}
                                        >
                                            <td>
                                                <button
                                                    type="button"
                                                    className="tools-row__name-btn"
                                                    aria-current={active ? "true" : undefined}
                                                    title={tool.name}
                                                >
                                                    {tool.label}
                                                </button>
                                                <div className="tools-row__desc" title={desc}>
                                                    {desc}
                                                </div>
                                            </td>
                                            <td>
                                                <div className="tools-row__badges">
                                                    <CategoryTag
                                                        category={tool.category}
                                                        label={t}
                                                    />
                                                    <LoadingTag loading={tool.loading} label={t} />
                                                </div>
                                            </td>
                                            <td>
                                                <div className="tools-row__badges">
                                                    <SubagentTag
                                                        available={tool.availableInSubagent}
                                                        label={t}
                                                    />
                                                    {dimKey && (
                                                        <Badge tone="inherit" size="xs">
                                                            {t(dimKey)}
                                                        </Badge>
                                                    )}
                                                    {tool.blocked && (
                                                        <Badge
                                                            tone="danger"
                                                            size="xs"
                                                            title={tool.blockedReason}
                                                        >
                                                            {t(
                                                                blockedReasonKey(
                                                                    tool.blockedReason,
                                                                ),
                                                            )}
                                                        </Badge>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                </div>
            </div>
            <div className="tools-detail catalog-detail">
                {!selectedTool ? (
                    <EmptyState title={t("tools.selectToView")} />
                ) : (
                    <div className="ui-detail-card">
                        <h2 className="tools-detail-name">{selectedTool.name}</h2>
                        <div className="tools-detail-meta">
                            <CategoryTag category={selectedTool.category} label={t} />
                            <LoadingTag loading={selectedTool.loading} label={t} />
                            <SubagentTag available={selectedTool.availableInSubagent} label={t} />
                            {selectedTool.dimensionNote &&
                                dimensionNoteKey(selectedTool.dimensionNote) && (
                                    <Badge tone="inherit" size="xs">
                                        {t(dimensionNoteKey(selectedTool.dimensionNote) as string)}
                                    </Badge>
                                )}
                            {selectedTool.blocked && (
                                <Badge tone="danger" size="xs">
                                    {t(blockedReasonKey(selectedTool.blockedReason))}
                                </Badge>
                            )}
                        </div>
                        <p className="tools-detail-description" title={selectedTool.description}>
                            {selectedTool.description || t("tools.noDescription")}
                        </p>
                        {selectedTool.inputSchema ? (
                            <>
                                <div className="tools-detail-schema-label">
                                    {t("tools.schemaLabel")}
                                </div>
                                <div className="tools-detail-schema tools-detail-schema--fill ui-code-preview">
                                    <HighlightedCode
                                        code={JSON.stringify(selectedTool.inputSchema, null, 2)}
                                        lang="json"
                                    />
                                </div>
                            </>
                        ) : (
                            <p className="tools-detail-empty">{t("tools.noSchema")}</p>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
