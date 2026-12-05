/**
 * planExit tool view — renders the attached plan Markdown artifact card (when
 * published by `planExit`) directly above the Approve / Reject question card.
 *
 * `tool.details.questions` and `tool.details.artifact` are written by
 * `applyEventToMessages` from `tool_end.details` and preserved across the
 * approval round-trip.
 */

import { useContext } from "react";
import { ArtifactViewContext } from "../../hooks/useArtifactViewContext";
import { ArtifactCard, extractArtifactSummary } from "./artifactView";
import { AskUserToolView } from "./askUserView";
import { type ToolViewProps, toolViews } from "./registry";

function PlanExitToolView(props: ToolViewProps) {
    const artifact = extractArtifactSummary(props.tool.details);
    const target = useContext(ArtifactViewContext);
    if (!artifact) {
        return <AskUserToolView {...props} />;
    }
    return (
        <div className="plan-exit-card">
            <ArtifactCard
                key={JSON.stringify([target?.cwd, target?.sid, artifact.id])}
                artifact={artifact}
            />
            <AskUserToolView {...props} />
        </div>
    );
}

toolViews.planExit = { summary: () => null, body: PlanExitToolView };
