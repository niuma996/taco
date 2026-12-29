/**
 * agentAbort inline view — one-line stop receipt derived from details.stopped
 * rather than a raw subSessionId line.
 */

import { useT } from "../../i18n/useI18n";
import { fallbackInlineText } from "./_util";
import { type ToolViewProps, toolViews } from "./registry";

function AgentAbortInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    const details = (tool.details ?? {}) as { stopped?: unknown };
    let text: string;
    if (tool.status === "running") {
        text = t("activity.agentAbortRunning");
    } else if (details.stopped === true) {
        text = t("activity.agentAbortStopped");
    } else if (details.stopped === false) {
        text = t("activity.agentAbortNotRunning");
    } else {
        text = fallbackInlineText(tool);
    }
    return <span title={text}>{text}</span>;
}

toolViews.agentAbort = { presentation: "inline", body: AgentAbortInlineView };
