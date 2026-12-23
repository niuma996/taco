/**
 * planExit view — published plan Markdown artifact card above localized Approve/Reject/Cancel card.
 * questions and artifact persisted on tool.details by applyEventToMessages; canonical English keys/labels still sent to session.submitAnswers so server check stays locale-agnostic.
 */

import { useContext, useMemo } from "react";
import { ArtifactViewContext } from "../../hooks/useArtifactViewContext";
import { useT } from "../../i18n/useI18n";
import { ArtifactCard, extractArtifactSummary } from "./artifactView";
import { type AskUserDisplayFormatter, AskUserToolView } from "./askUserView";
import { type ToolViewProps, toolViews } from "./registry";

function PlanExitToolView(props: ToolViewProps) {
    const { t } = useT();
    const artifact = extractArtifactSummary(props.tool.details);
    const target = useContext(ArtifactViewContext);

    const displayFormatter = useMemo<AskUserDisplayFormatter>(
        () => ({
            header: (h) => (h === "planExit" ? t("plan.cardHeader") : h),
            question: (q) => (q === "Approve this plan?" ? t("plan.approvalQuestion") : q),
            option: (opt) => {
                if (opt.label === "Approve") {
                    return { label: t("plan.approveLabel"), description: t("plan.approveDesc") };
                }
                if (opt.label === "Reject") {
                    return { label: t("plan.rejectLabel"), description: t("plan.rejectDesc") };
                }
                if (opt.label === "Cancel") {
                    return { label: t("plan.cancelLabel"), description: t("plan.cancelDesc") };
                }
                return opt;
            },
            selectedValue: (v) => {
                if (v === "Approve") return t("plan.approveLabel");
                if (v === "Reject") return t("plan.rejectLabel");
                if (v === "Cancel") return t("plan.cancelLabel");
                return v;
            },
        }),
        [t],
    );

    if (!artifact) {
        return <AskUserToolView {...props} displayFormatter={displayFormatter} />;
    }
    return (
        <div className="plan-exit-card">
            <ArtifactCard
                key={JSON.stringify([target?.cwd, target?.sid, artifact.id])}
                artifact={artifact}
            />
            <AskUserToolView {...props} displayFormatter={displayFormatter} />
        </div>
    );
}

toolViews.planExit = { summary: () => null, body: PlanExitToolView };
