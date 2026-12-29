/**
 * skill inline view — resolved skill name as one plain line. Surfaces
 * runAs:'subagent' since those run in a child session instead of injecting into
 * the current one; a not-found result (status ok, details.found false) gets
 * warning tone instead of a green check.
 */

import { useT } from "../../i18n/useI18n";
import type { UiToolCall } from "../../lib/chat/chatUtils";
import { fallbackInlineText, truncate } from "./_util";
import { type ToolViewProps, type ToolViewTone, toolViews } from "./registry";

interface SkillToolDetailsShape {
    skillName?: unknown;
    found?: unknown;
    runAs?: unknown;
}

function summarizeSkill(tool: UiToolCall): string {
    const details = (tool.details ?? {}) as SkillToolDetailsShape;
    const args = (tool.args ?? {}) as { skill?: unknown };
    // details wins: a running card only has args, but once the result lands the
    // sidecar's own name is what actually resolved.
    const name =
        typeof details.skillName === "string" && details.skillName.length > 0
            ? details.skillName
            : typeof args.skill === "string"
              ? args.skill
              : "";
    if (name === "") return "";
    const head = truncate(name, 60);
    return details.runAs === "subagent" ? `${head} · subagent` : head;
}

function skillTone(tool: UiToolCall): ToolViewTone {
    if (tool.status !== "ok") return "default";
    const details = (tool.details ?? {}) as SkillToolDetailsShape;
    return details.found === false ? "warning" : "default";
}

function SkillInlineView({ tool }: ToolViewProps) {
    const { t } = useT();
    const name = summarizeSkill(tool);
    const details = (tool.details ?? {}) as SkillToolDetailsShape;
    let text: string;
    if (tool.status === "running") {
        text = name ? t("activity.skillLoading", { name }) : fallbackInlineText(tool);
    } else if (tool.status === "ok" && details.found === false) {
        text = t("activity.skillNotFound", { name: name || fallbackInlineText(tool) });
    } else {
        text = name ? t("activity.skillLoaded", { name }) : fallbackInlineText(tool);
    }
    return <span title={text}>{text}</span>;
}

toolViews.skill = { presentation: "inline", body: SkillInlineView, tone: skillTone };
