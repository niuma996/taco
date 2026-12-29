/**
 * ToolCardShell — the tool card. Owns outer chrome (presentation preset, status
 * icon, raw input disclosure, error summary) and resolves body/summary overrides
 * from toolViews/registry. Callers pass only extra content (e.g. permission prompts).
 */

import { ChevronRight, CircleCheck, CircleX, LoaderCircle, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useT } from "../i18n/useI18n";
import type { UiToolCall } from "../lib/chat/chatUtils";
import { HighlightedCode } from "./HighlightedCode";
import { firstNonEmptyLine, truncate } from "./toolViews/_util";
import { DefaultToolBody, defaultSummary } from "./toolViews/defaults";
import { resolveToolView, type ToolViewTone } from "./toolViews/registry";
import { IconButton } from "./ui/IconButton";
import { IconSwap } from "./ui/IconSwap";

export interface ToolCardShellProps {
    tool: UiToolCall;
    /** Appended below the body; not a region, and not overridable per tool. */
    children?: ReactNode;
}

/** Pretty-printed args, or a bare string when they are not an object. */
function formatRawArgs(args: unknown): string {
    if (args === undefined) return "";
    if (typeof args === "string") return args;
    try {
        return JSON.stringify(args, null, 2);
    } catch {
        // Cyclic or otherwise unserialisable — String() beats showing nothing.
        return String(args);
    }
}

function statusIconIndex(isRunning: boolean, isError: boolean, tone: ToolViewTone): number {
    if (isRunning) return 0;
    if (isError || tone === "danger") return 2;
    if (tone === "warning") return 3;
    return 1;
}

/* Status icons cross-fade via IconSwap; the spinner rotates only when active
   so hidden icons never keep burning frames. */
function StatusIcon({ active }: { active: number }) {
    return (
        <IconSwap
            className="tool-card-icon"
            icons={[
                <LoaderCircle
                    size={14}
                    key="running"
                    aria-hidden="true"
                    className={active === 0 ? "spin" : undefined}
                />,
                <CircleCheck size={14} key="ok" aria-hidden="true" />,
                <CircleX size={14} key="error" aria-hidden="true" />,
                <TriangleAlert size={14} key="warning" aria-hidden="true" />,
            ]}
            active={active}
        />
    );
}

function rawChevronClass(open: boolean): string {
    return `tool-card-raw-chevron ${open ? "tool-card-raw-chevron--open" : ""}`;
}

function DetailsToggleButton({
    open,
    onToggle,
    label,
    className,
}: {
    open: boolean;
    onToggle: () => void;
    label: string;
    className: string;
}) {
    return (
        <IconButton
            size="sm"
            className={className}
            onClick={onToggle}
            aria-expanded={open}
            aria-label={label}
            title={label}
        >
            <ChevronRight size={12} aria-hidden="true" className={rawChevronClass(open)} />
        </IconButton>
    );
}

export function ToolCardShell({ tool, children }: ToolCardShellProps) {
    const { t } = useT();
    const [rawOpen, setRawOpen] = useState(false);
    const spec = resolveToolView(tool.name);
    const presentation = spec?.presentation ?? "card";
    const Body = spec?.body ?? DefaultToolBody;

    // Serialized only while open — a long session holds hundreds of collapsed cards, some with file-sized write/edit arguments.
    const hasRawArgs = tool.args !== undefined && tool.args !== "";
    const rawArgs = rawOpen ? formatRawArgs(tool.args) : "";

    const isRunning = tool.status === "running";
    const isError = tool.status === "error";
    const statusClass = isRunning
        ? "tool-card running"
        : isError
          ? "tool-card error"
          : "tool-card ok";

    if (presentation !== "card") {
        const tone = tool.status === "ok" ? (spec?.tone?.(tool) ?? "default") : "default";
        const iconIndex = statusIconIndex(isRunning, isError, tone);
        const hasResult = Boolean(tool.resultText);
        const hasDetails = hasRawArgs || hasResult;
        const inspectToggle = hasDetails ? (
            <DetailsToggleButton
                open={rawOpen}
                onToggle={() => setRawOpen((v) => !v)}
                label={t("activity.toolDetails")}
                className="tool-details-toggle"
            />
        ) : null;
        const detailsPanel =
            rawOpen && hasDetails ? (
                <div className="tool-details-panel">
                    {hasRawArgs && (
                        <div className="tool-details-section">
                            <div className="tool-details-label">{t("activity.toolInputLabel")}</div>
                            <HighlightedCode
                                code={rawArgs}
                                lang={typeof tool.args === "object" ? "json" : "text"}
                                className="tool-card-raw tool-details-code"
                            />
                        </div>
                    )}
                    {hasResult && tool.resultText && (
                        <div className="tool-details-section">
                            <div className="tool-details-label">
                                {t("activity.toolResultLabel")}
                            </div>
                            <pre className="tool-card-result tool-details-result">
                                {truncate(tool.resultText, 4000)}
                            </pre>
                        </div>
                    )}
                </div>
            ) : null;
        const firstErrorLine = firstNonEmptyLine(tool.resultText);
        const errorHeadline = firstErrorLine
            ? truncate(firstErrorLine, 120)
            : t("activity.toolInterrupted");

        if (presentation === "frameless") {
            return (
                <div
                    className={`tool-presentation-frameless${
                        tone !== "default" ? ` tool-tone-${tone}` : ""
                    }`}
                    data-tool-id={tool.id}
                    aria-busy={isRunning}
                >
                    {isRunning ? (
                        <>
                            <div className="tool-frameless-status">
                                <StatusIcon active={iconIndex} />
                                <span className="tool-frameless-status-name">{tool.name}</span>
                                {inspectToggle}
                            </div>
                            {detailsPanel}
                        </>
                    ) : isError ? (
                        <>
                            <div className="tool-frameless-error">
                                <StatusIcon active={iconIndex} />
                                <span className="tool-frameless-error-text" role="alert">
                                    {errorHeadline}
                                </span>
                                {inspectToggle}
                            </div>
                            {detailsPanel}
                        </>
                    ) : (
                        <>
                            <div className="tool-frameless-stage">
                                <Body tool={tool} />
                                {hasDetails ? (
                                    <button
                                        type="button"
                                        className={`tool-hover-bar${
                                            rawOpen ? " tool-hover-bar--pinned" : ""
                                        }`}
                                        aria-expanded={rawOpen}
                                        title={t("activity.toolDetails")}
                                        onClick={() => setRawOpen((v) => !v)}
                                    >
                                        <StatusIcon active={iconIndex} />
                                        <span className="tool-hover-bar-name">{tool.name}</span>
                                        <ChevronRight
                                            size={12}
                                            aria-hidden="true"
                                            className={rawChevronClass(rawOpen)}
                                        />
                                    </button>
                                ) : (
                                    <div className="tool-hover-bar">
                                        <StatusIcon active={iconIndex} />
                                        <span className="tool-hover-bar-name">{tool.name}</span>
                                    </div>
                                )}
                            </div>
                            {detailsPanel}
                        </>
                    )}
                    {children}
                </div>
            );
        }

        const toneClass = isError
            ? " tool-presentation-inline--error"
            : tone !== "default"
              ? ` tool-presentation-inline--${tone}`
              : "";
        return (
            <div
                className={`tool-presentation-inline${toneClass}`}
                data-tool-id={tool.id}
                aria-busy={isRunning}
            >
                <div className="tool-inline-row">
                    <StatusIcon active={iconIndex} />
                    <div className="tool-inline-content">
                        {isError ? (
                            <span
                                className="tool-inline-error-text"
                                role="alert"
                                title={errorHeadline}
                            >
                                {errorHeadline}
                            </span>
                        ) : (
                            <Body tool={tool} />
                        )}
                    </div>
                    {inspectToggle}
                </div>
                {detailsPanel}
                {children}
            </div>
        );
    }

    const summary = spec?.summary ? spec.summary(tool) : defaultSummary(tool);

    return (
        <div className={statusClass} data-tool-id={tool.id} aria-busy={isRunning}>
            <div className="tool-card-head">
                <StatusIcon active={statusIconIndex(isRunning, isError, "default")} />
                <span className="tool-card-name">{tool.name}</span>
                {summary && <span className="tool-card-summary">{summary}</span>}
                {hasRawArgs && (
                    <DetailsToggleButton
                        open={rawOpen}
                        onToggle={() => setRawOpen((v) => !v)}
                        label={t("activity.toolRawArgs")}
                        className="tool-card-raw-toggle"
                    />
                )}
            </div>
            {rawOpen && hasRawArgs && (
                <HighlightedCode
                    code={rawArgs}
                    // Non-object args are shown verbatim and are not valid JSON,
                    // so highlighting them as JSON would mis-tokenise.
                    lang={typeof tool.args === "object" ? "json" : "text"}
                    className="tool-card-raw"
                />
            )}
            <Body tool={tool} />
            {children}
        </div>
    );
}
