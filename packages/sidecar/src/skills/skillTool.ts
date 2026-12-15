/**
 * SkillTool — lets the LLM invoke a named skill by injecting its body into context.
 * Input: { skill: string (name), args?: string }
 *
 *  - inline skills: enqueue a `<skill_body name="…">` message for the reinjector
 *    hook. Body is NOT in the tool result (avoids cache-key bloat and
 *    double-delivery with the pending queue).
 *  - subagent skills: calls spawnSkillSubagent to run in a sandboxed session.
 */

import type { Static } from "typebox";
import { Type } from "typebox";
import type { SubagentProgressSink } from "../agents/types.ts";
import { officecliMissingNote } from "../lib/officecliHint.ts";
import type {
    AgentHarnessTool,
    AgentHarnessToolUpdateCallback,
    AgentToolResult,
    Context,
    ExecutionToolContext,
    Skill,
} from "../runtime/pi/types.ts";
import { readSkillFrontmatter, type SkillFrontmatter } from "./skillFrontmatter.ts";
import { createSkillBodyMessage } from "./skillMessages.ts";
import type { SkillReinjectorHandle } from "./skillReinjector.ts";

export interface SkillToolDetails {
    skillName: string;
    found: boolean;
    runAs?: "inline" | "subagent";
}

export interface SkillSubagentResult {
    /** Absent when the spawn failed before a child session existed. */
    subSessionId?: string;
    resultText: string;
    isError: boolean;
}

export interface SpawnSkillSubagentOptions {
    /** Parent session id — required so the subagent session has correct metadata + depth chain. */
    parentSessionId: string;
    parentToolCallId: string;
    /** Skill name — used for subagent metadata (agentType, parentSessionId linking) and log messages. */
    skillName: string;
    /** Full skill payload — content + frontmatter. Spawner picks runAs / allowedTools / model from `frontmatter`. */
    skillContent: string;
    skillFrontmatter: SkillFrontmatter;
    args: string;
    signal?: AbortSignal;
    /** Tool progress sink — forwarded from the calling tool's own `onUpdate`. */
    onUpdate?: SubagentProgressSink;
}

const skillSchema = Type.Object({
    skill: Type.String({ description: "The name of the skill to invoke." }),
    args: Type.Optional(
        Type.String({ description: "Arguments to pass to the skill ($ARGUMENTS or appended)." }),
    ),
});
type SkillToolInput = Static<typeof skillSchema>;

/**
 * Factory: builds the Skill tool with access to the skill list.
 * getSkills is a thunk, not a snapshot array — SessionRegistry mutates its
 * backing skill list on hot reload (see updateSkills), and re-reading on
 * every execute() is what makes an already-built tool object see the
 * post-reload list without the workspace rebuilding the tool itself.
 * spawnSkillSubagent is optional — if absent, subagent mode returns a clear error.
 * parentSessionId is captured in the closure so subagent mode can set correct metadata.
 * getReinjector is a thunk that returns the per-session reinjector handle (set after
 * AttachedSession.create() wires the harness hooks).
 */
export function createSkillTool(
    getSkills: () => readonly Skill[],
    options: {
        parentSessionId: string;
        getReinjector: () => SkillReinjectorHandle | undefined;
        spawnSkillSubagent?: (opts: SpawnSkillSubagentOptions) => Promise<SkillSubagentResult>;
        /**
         * Appended to the tool description — where a new SKILL.md should go and
         * which frontmatter keys taco reads. Falsy (including "") is treated as
         * "omit": callers that don't have a workspace-resolved guidance string
         * (e.g. ad-hoc test construction) get the base description unchanged.
         */
        skillAuthoringGuidance?: string;
        /**
         * PATH lookup for the officecli missing-binary note. Tests pass a stub;
         * production walks process.env.PATH, already merged with the login shell.
         */
        commandOnPath?: (name: string) => boolean;
        /**
         * Subagent access gate (same predicate SessionRegistry uses to mount
         * the `agent` tools). When it returns false, `runAs: subagent` skills
         * are refused with a clear error instead of spawning — the skill tool
         * stays available for inline skills.
         */
        isSubagentAllowed?: () => boolean;
    },
): AgentHarnessTool<ExecutionToolContext, typeof skillSchema, SkillToolDetails> {
    const { parentSessionId, getReinjector, spawnSkillSubagent, skillAuthoringGuidance } = options;
    const baseDescription =
        "Invoke a skill — a specialized playbook or workflow loaded from the skill library. " +
        "Use this when the task matches a skill's description. " +
        "Inline skills inject their body into the current context after this call completes. " +
        "Skills configured with runAs=subagent execute in a child session and return its result instead of injecting the body here.";
    return {
        name: "skill",
        label: "skill",
        description: skillAuthoringGuidance
            ? `${baseDescription}\n\n${skillAuthoringGuidance}`
            : baseDescription,
        parameters: skillSchema,

        async execute(
            toolCallId: string,
            params: SkillToolInput,
            onUpdate: AgentHarnessToolUpdateCallback<SkillToolDetails>,
            _toolContext: unknown,
            _invocation: unknown,
            piContext: Context,
        ): Promise<AgentToolResult<SkillToolDetails>> {
            // pi 0.85 carries cancellation on the Context rather than a
            // dedicated parameter.
            const signal = piContext.abortSignal;
            const skills = getSkills();
            const skill = skills.find((s) => s.name === params.skill);
            if (!skill) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Skill "${params.skill}" not found. Available skills: ${skills.map((s) => s.name).join(", ") || "(none)"}`,
                        },
                    ],
                    details: { skillName: params.skill, found: false },
                };
            }

            const skillFrontmatter = readSkillFrontmatter(skill.filePath);
            const runAs = skillFrontmatter.runAs ?? "inline";
            // The skill body says how to install, but not whether the binary is
            // missing right now. Say so here so the model does not learn it from
            // `command not found`.
            const note = officecliMissingNote(skill.name, options.commandOnPath);
            const skillBody = note ? { ...skill, content: `${note}\n\n${skill.content}` } : skill;

            // inlineOnly: a skill that only makes sense in the calling session.
            // The fan-out skill is the canonical example — it teaches the model
            // to dispatch `agent` calls, which a subagent cannot route back to
            // the parent. Reject subagent-mode invocation up front so the model
            // sees a clear error in the tool result and can correct the call,
            // rather than silently running the wrong shape.
            if (runAs === "subagent" && skillFrontmatter.inlineOnly === true) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Skill "${skill.name}" is inline-only and cannot run as a subagent. Invoke it from the main session via the inline path instead.`,
                        },
                    ],
                    details: { skillName: skill.name, found: true, runAs: "subagent" },
                };
            }

            if (runAs === "subagent" && options.isSubagentAllowed && !options.isSubagentAllowed()) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Skill "${skill.name}" requires subagent mode, but this session's subagent access is disabled by its tool policy (subagents: "deny"). Invoke an inline skill or ask the owner to enable subagents.`,
                        },
                    ],
                    details: { skillName: skill.name, found: true, runAs: "subagent" },
                };
            }

            if (runAs === "subagent") {
                if (!spawnSkillSubagent) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Skill "${skill.name}" requires subagent mode, which is not available in this context.`,
                            },
                        ],
                        details: { skillName: skill.name, found: true, runAs: "subagent" },
                    };
                }

                const result = await spawnSkillSubagent({
                    parentSessionId,
                    parentToolCallId: toolCallId,
                    skillName: skill.name,
                    skillContent: skillBody.content,
                    skillFrontmatter,
                    args: params.args ?? "",
                    signal,
                    onUpdate,
                });

                const text = result.isError
                    ? `skill subagent error: ${result.resultText}${note ? `\n\n${note}` : ""}`
                    : result.resultText;

                return {
                    content: [{ type: "text", text }],
                    details: { skillName: skill.name, found: true, runAs: "subagent" },
                };
            }

            // Inline path — push to per-session reinjector.
            const reinjector = getReinjector();
            if (reinjector) {
                reinjector.markInvoked(skill.name);
                const msg = createSkillBodyMessage(skillBody, params.args ?? "");
                reinjector.enqueueInlineInjection(msg);
            }

            return {
                content: [
                    {
                        type: "text",
                        text: `${
                            reinjector
                                ? `Skill "${skill.name}" activated. The skill body is now available in context.`
                                : `Skill "${skill.name}" activation has no session reinjector wired — body not injected.`
                        }${note ? `\n\n${note}` : ""}`,
                    },
                ],
                details: { skillName: skill.name, found: true, runAs: "inline" },
            };
        },
    };
}
