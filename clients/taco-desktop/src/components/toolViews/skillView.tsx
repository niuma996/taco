/**
 * skill summary — name of loaded skill (avoids default JSON dump of { skill, args }).
 * Prefers details.skillName (set on every branch incl not-found), falls back to args.skill while running before result lands.
 * Surfaces runAs:'subagent' since those run in a child session instead of injecting into current one.
 */

import type { UiToolCall } from "../../lib/chat/chatUtils";
import { truncate } from "./_util";
import { toolViews } from "./registry";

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

// Summary only: the body is the tool's own activation message, which already
// reads as a sentence and needs no special rendering.
toolViews.skill = { summary: summarizeSkill };
