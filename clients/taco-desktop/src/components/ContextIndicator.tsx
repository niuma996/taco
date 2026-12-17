/**
 * ContextIndicator — topbar context-usage pill.
 *
 * Shows the current session's context usage, ratio, and color band. Click to
 * open a popover with modelId, last-compaction time, cache-hit stats, and a
 * manual compact action. The ring itself only toggles the popover — compacting
 * from the ring click would hide the details the popover exists to show.
 *
 * Color band follows the compaction threshold:
 *   ratio < threshold → neutral; r ≥ threshold → warn; r > threshold + 0.15 → danger; r > 1 → overflow.
 */

import * as Popover from "@radix-ui/react-popover";
import type { SessionContextInfoResult } from "@taco-ai/protocol";
import { Minimize2 } from "lucide-react";
import { useState } from "react";
import { useNow } from "../hooks/useNow.ts";
import { useT, useUiLanguage } from "../i18n/useI18n.ts";
import { formatRelativeTime } from "../lib/relativeTime.ts";

export interface ContextIndicatorProps {
    info: SessionContextInfoResult | null;
    loading: boolean;
    /** Current compaction threshold; defaults to 0.7. */
    threshold?: number;
    /**
     * Compaction in progress (auto or manual). Set from the sidecar's
     * compaction_started push; cleared when compaction finishes. While set, the
     * pill shows a "Compacting" label and the Compact button is disabled.
     */
    compacting?: boolean;
    /**
     * Manual compact. The parent owns the RPC; this component closes the
     * popover after firing so the ring can switch to the compacting state.
     * Omitted when the parent has no session to compact.
     */
    onCompact?: () => void;
    /**
     * True while the session has a turn in flight. Manual compact does not
     * wait for idle, so it would return `busy`; disable rather than toast.
     */
    sessionBusy?: boolean;
    className?: string;
}

function bucket(ratio: number, threshold: number): "neutral" | "warn" | "danger" | "overflow" {
    if (ratio > 1) return "overflow";
    if (ratio > threshold + 0.15) return "danger";
    if (ratio >= threshold) return "warn";
    return "neutral";
}

function formatTokens(t: number): string {
    if (t < 1000) return `${t}`;
    if (t < 10_000) return `${(t / 1000).toFixed(1)}k`;
    return `${Math.round(t / 1000)}k`;
}

export function ContextIndicator(props: ContextIndicatorProps) {
    const {
        info,
        loading,
        threshold = 0.7,
        compacting = false,
        onCompact,
        sessionBusy = false,
        className,
    } = props;
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const [popoverOpen, setPopoverOpen] = useState(false);

    const cls = (local: string) => [local, className].filter(Boolean).join(" ");

    if (!info) {
        // No usage data yet (fresh session or the first fetch hasn't landed):
        // render nothing rather than a placeholder dash.
        return null;
    }

    // `compacting` is a class-only signal here — it does not freeze `ratio`.
    // The "freeze during compaction" UX comes from `useSessionContextInfo`
    // handling `compaction_started` (set compacting, no refresh) and
    // `compaction_finished` (clear compacting, defer refresh to the parent
    // so the toast lands first). Once the parent has toasted and called
    // refresh, the new ratio repaints.
    const ratio = Number.isFinite(info.ratio) ? info.ratio : 0;
    const klass = compacting ? "neutral" : bucket(ratio, threshold);
    const pct = Math.round(ratio * 100);

    // Ring progress (Claude Code-style): SVG ring with the percentage in the
    // center. Radius/circumference drive the stroke-dasharray; clamp to [0,100]
    // to avoid overflow.
    const ringR = 7;
    const ringC = 2 * Math.PI * ringR;
    const ringFill = Math.min(100, Math.max(0, pct)) / 100;

    const hitPct =
        info.cacheHitRatio !== undefined ? `${Math.round(info.cacheHitRatio * 100)}%` : "—";
    const turnsPct =
        info.cacheHitRatioTurns !== undefined
            ? `${Math.round(info.cacheHitRatioTurns * 100)}%`
            : undefined;
    const read = info.cacheRead !== undefined ? formatTokens(info.cacheRead) : "—";

    return (
        <div className="context-indicator-root">
            <Popover.Root open={popoverOpen} onOpenChange={setPopoverOpen}>
                <Popover.Trigger asChild>
                    <button
                        type="button"
                        className={cls(
                            `topbar-context-indicator topbar-context-indicator--${klass}${compacting ? " topbar-context-indicator--compacting" : ""}`,
                        )}
                        aria-label={`${t("context.indicatorLabel")} ${pct}%${compacting ? ` (${t("context.compactingInProgress")})` : ""}`}
                        aria-busy={compacting || loading || undefined}
                    >
                        <svg
                            className="topbar-context-indicator__ring"
                            viewBox="0 0 20 20"
                            aria-hidden="true"
                        >
                            {/* Track ring */}
                            <circle
                                className="topbar-context-indicator__ring-track"
                                cx="10"
                                cy="10"
                                r={ringR}
                                fill="none"
                            />
                            {/* Progress ring: starts at 12 o'clock, fills clockwise. */}
                            <circle
                                className="topbar-context-indicator__ring-fill"
                                cx="10"
                                cy="10"
                                r={ringR}
                                fill="none"
                                strokeDasharray={ringC}
                                strokeDashoffset={ringC * (1 - ringFill)}
                                transform="rotate(-90 10 10)"
                            />
                            <text
                                className="topbar-context-indicator__ring-text"
                                x="10"
                                y="10"
                                textAnchor="middle"
                                dominantBaseline="central"
                            >
                                {pct}
                            </text>
                        </svg>
                        {compacting && (
                            <span className="topbar-context-indicator__compacting-label">
                                {t("context.compacting")}
                            </span>
                        )}
                    </button>
                </Popover.Trigger>

                <Popover.Portal>
                    <Popover.Content
                        className="context-indicator-popover"
                        side="top"
                        align="end"
                        sideOffset={6}
                        collisionPadding={8}
                    >
                        <div className="context-indicator-popover__row">
                            {info.modelId} · {info.provider}
                        </div>
                        <div className="context-indicator-popover__row">
                            {formatTokens(info.usedTokens)} / {formatTokens(info.contextWindow)}
                        </div>
                        {info.lastCompactionAt && (
                            <div className="context-indicator-popover__row">
                                {t("context.lastCompaction")}:{" "}
                                {formatRelativeTime(info.lastCompactionAt, lng, nowMs) ||
                                    info.lastCompactionAt}
                            </div>
                        )}
                        <div className="context-indicator-popover__row context-indicator-popover__row--cache">
                            {t("context.cacheHit", { pct: hitPct, read })}
                        </div>
                        {turnsPct !== undefined && turnsPct !== hitPct && (
                            <div className="context-indicator-popover__row context-indicator-popover__row--cache">
                                {t("context.cacheHitTurns", { pct: turnsPct })}
                            </div>
                        )}
                        {compacting && (
                            <div className="context-indicator-popover__row context-indicator-popover__row--warn">
                                {t("context.compactingInProgress")}
                            </div>
                        )}
                        {onCompact && (
                            <div className="context-indicator-popover__actions">
                                <button
                                    type="button"
                                    className="context-indicator-popover__compact"
                                    disabled={compacting || sessionBusy}
                                    onClick={() => {
                                        onCompact();
                                        setPopoverOpen(false);
                                    }}
                                >
                                    <Minimize2 size={12} aria-hidden="true" />
                                    {t("context.compactNow")}
                                </button>
                            </div>
                        )}
                    </Popover.Content>
                </Popover.Portal>
            </Popover.Root>
        </div>
    );
}
