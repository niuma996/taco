/**
 * Skill body argument interpolation — local function-replacer impl (safe against $$/$&/$'/$` tokens in args which pi substituteArgs string replacement misinterprets).
 * Fallback: body lacking $ARGUMENTS placeholder with non-empty args appends `\n\nArguments: {args}` so legacy SKILL.md files still surface args.
 */

import type { AgentMessage } from "../runtime/pi/types.ts";
import { tagWrap } from "../tags/builder.ts";

export function interpolateArgs(body: string, args: string): string {
    if (body.includes("$ARGUMENTS")) {
        return body.replace(/\$ARGUMENTS/g, () => args);
    }
    return args ? `${body}\n\nArguments: ${args}` : body;
}

/**
 * Build a user message wrapping the skill body as `<skill_body name="…">`.
 * Used for both one-shot activations (pending queue) and reinjection after compaction.
 * The `name` attribute is the pin / TUI / reinjector identity — colon-form
 * `<skill_body:NAME>` is not a balanced tag and is not parsed.
 */
export function createSkillBodyMessage(
    skill: { name: string; content: string },
    args = "",
): AgentMessage {
    const body = interpolateArgs(skill.content, args);
    return {
        role: "user",
        content: tagWrap("skill_body", body, { name: skill.name }),
        timestamp: Date.now(),
    };
}
