import { randomBytes } from "node:crypto";
import type { SessionId, WorkspaceId } from "@taco-ai/protocol";
import type { Static } from "typebox";
import { Type } from "typebox";
import { enterPlanMode, isPlanModeActive, type PlanModeState } from "../plan/planModeState.ts";
import { getPlanPath, getPlansDir } from "../plan/planPersistence.ts";
import type { PlanSnapshotPublisher } from "../plan/planPushAdapter.ts";
import type { AgentHarnessTool, ExecutionToolContext, TextContent } from "../runtime/pi/types.ts";

const planEnterSchema = Type.Object({});

type PlanEnterInput = Static<typeof planEnterSchema>;

export function createPlanEnterTool(
    state: PlanModeState,
    projectDir: string,
    publisher: PlanSnapshotPublisher | undefined,
    sessionId: SessionId,
): AgentHarnessTool<ExecutionToolContext> {
    return {
        name: "planEnter",
        label: "planEnter",
        description: [
            "Enter plan mode BEFORE writing code or modifying project files.",
            "",
            "When to use:",
            "- Non-trivial tasks needing user sign-off: multi-file refactors, new features with design choices, or ambiguous scope.",
            "- Do NOT use for trivial tasks: one-line fixes, simple questions, or fully specified changes.",
            "",
            "While in plan mode:",
            "- Use available read-only tools (and an explorer subagent only when available and helpful) to inspect code and resolve required user decisions.",
            "- Write the plan to `.taco/plans/<slug>.md` without implementing project changes. Writes to any other path prompt the user for approval — only do so when the user named that path.",
            "- Call `planExit` when the plan is ready for user approval.",
        ].join("\n"),
        parameters: planEnterSchema,
        executionMode: "sequential",
        taco: {
            promptSummary:
                "Enter plan mode before non-trivial work that needs user sign-off; exit with `planExit` when ready.",
            mutates: false,
        },
        async execute(
            _toolCallId: string,
            _params: PlanEnterInput,
            _onUpdate: unknown,
            context: ExecutionToolContext,
        ): Promise<{ content: TextContent[]; details: { slug: string; planPath: string } }> {
            if (isPlanModeActive(state)) {
                throw new Error("Already in plan mode. Exit plan mode before re-entering.");
            }

            const date = new Date().toISOString().split("T")[0];
            const hex = randomBytes(3).toString("hex");
            const slug = `${date}-${hex}`;

            enterPlanMode(state, slug);

            publisher?.publishPlanState(context.env.cwd as WorkspaceId, sessionId, {
                active: true,
                currentSlug: slug,
            });

            const plansDir = getPlansDir(projectDir);
            const planPath = getPlanPath(plansDir, slug);

            return {
                content: [
                    {
                        type: "text",
                        text: `Entered plan mode: **${slug}**\n\nPlan path: ${planPath}\n\nUse available read-only tools to inspect relevant code and resolve required user decisions. You may write the plan document at ${planPath}; a write to another path is shown to the user for approval — use one only when the user named it. Delegate focused read-only exploration only when an explorer is available and it helps. Once the plan is implementable, call planExit for approval.`,
                    },
                ],
                details: {
                    slug,
                    planPath,
                },
            };
        },
    };
}
