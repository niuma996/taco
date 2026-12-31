import type { WorkspaceId } from "@taco-ai/protocol";
import { X } from "lucide-react";
import { useT } from "../../i18n/useI18n";
import type { SessionPlanState } from "../../lib/chat/sessionState";
import type { WorkspaceState } from "../../lib/chat/workspaceReducer";

/**
 * Read the per-session plan state to decide plan-mode visibility.
 *
 * Accepts a pre-projected `planState` so memoized shells (AppTopbar) don't
 * need the whole `workspaces` map; falls back to reading `workspaces` when
 * omitted.
 */
export function PlanModeIndicator({
    cwd,
    sid,
    planState,
    workspaces,
    onExitPlan,
}: {
    cwd: WorkspaceId;
    sid: string;
    planState?: SessionPlanState | null;
    workspaces?: Record<string, WorkspaceState>;
    onExitPlan?: () => void;
}) {
    const { t } = useT();
    const ps =
        planState !== undefined ? planState : workspaces?.[cwd]?.sessionStatesById[sid]?.planState;
    if (!ps?.active) return null;
    return (
        // <output> carries role="status"; pairing with aria-live="polite" makes the
        // plan-mode entry/exit announcement automatic for screen readers (same
        // pattern as ContextIndicator). The dot is purely decorative, so it's
        // marked aria-hidden to avoid being read aloud.
        <output className="plan-mode-indicator" aria-live="polite" title={t("plan.modeTooltip")}>
            <span className="plan-mode-dot" aria-hidden="true" />
            <span>
                {t("plan.modeLabel")} · {ps.currentSlug}
            </span>
            {onExitPlan && (
                <button
                    type="button"
                    className="plan-mode-exit-btn"
                    onClick={onExitPlan}
                    title={t("plan.exitTooltip")}
                    aria-label={t("plan.exitTooltip")}
                >
                    <X size={12} aria-hidden="true" />
                </button>
            )}
        </output>
    );
}
