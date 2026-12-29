/**
 * planEnter inline view — mode-switch receipt showing the plan slug.
 * Input args are {}, so raw details live in the shared details panel.
 */

import { useT } from "../../i18n/useI18n";
import { fallbackInlineText } from "./_util";
import { type ToolViewProps, toolViews } from "./registry";

function PlanEnterToolView({ tool }: ToolViewProps) {
    const { t } = useT();
    if (tool.status === "running") {
        const text = t("activity.planEnterRunning");
        return <span title={text}>{text}</span>;
    }
    const slug = (tool.details as { slug?: unknown } | undefined)?.slug;
    const text =
        typeof slug === "string" && slug.length > 0
            ? t("activity.planEntered", { slug })
            : fallbackInlineText(tool);
    return <span title={text}>{text}</span>;
}

toolViews.planEnter = { presentation: "inline", body: PlanEnterToolView };
