import { readFileSync } from "node:fs";
import type { ArtifactSummary, AskUserQuestion } from "@taco-ai/protocol";
import type { Static } from "typebox";
import { Type } from "typebox";
import type { ArtifactStore } from "../artifacts/artifactStore.ts";
import { createLogger } from "../lib/logger.ts";
import { isPlanModeActive, type PlanModeState } from "../plan/planModeState.ts";
import { getPlanPath, getPlansDir } from "../plan/planPersistence.ts";
import type {
    AgentHarnessTool,
    Context,
    ExecutionToolContext,
    TextContent,
} from "../runtime/pi/types.ts";
import { askUserAnswersSchema } from "./askUser.ts";
import type { TacoToolContext } from "./context.ts";

const log = createLogger("plan");

/** Approval question shown on the desktop; the server matches these labels. */
export const PLAN_APPROVAL_QUESTION = "Approve this plan?";
export const PLAN_APPROVAL_LABEL = "Approve";
export const PLAN_REJECT_LABEL = "Reject";
export const PLAN_CANCEL_LABEL = "Cancel";

/**
 * planExit parameter schema:
 *  - First call: {planSlug?}
 *  - Second call (user has answered): {answers}
 *
 * planSlug is Optional — on the second call the LLM may drop the field, so we
 * fall back to state.currentSlug (set during planEnter).
 */
const planExitSchema = Type.Object({
    planSlug: Type.Optional(
        Type.String({
            minLength: 1,
            description: "Slug of the plan document to exit (without .md).",
        }),
    ),
    answers: askUserAnswersSchema,
});

type PlanExitInput = Static<typeof planExitSchema>;

export interface PlanExitToolDetails {
    questions?: AskUserQuestion[];
    planContent: string;
    approved?: boolean;
    waiting?: boolean;
    artifact?: ArtifactSummary;
}

/** First call: show plan + return question, ask for user approval. */
function buildApprovalQuestion(planSlug: string, planContent: string) {
    const preview = planContent.slice(0, 600);
    const truncated = planContent.length > 600;
    return {
        text: `**Plan: \`${planSlug}\`**\n\n${preview}${truncated ? "\n..." : ""}\n\nPlease review this plan. If approved, exit plan mode. If rejected, you may update the .md plan file.`,
        questions: [
            {
                question: PLAN_APPROVAL_QUESTION,
                header: "planExit",
                options: [
                    {
                        label: PLAN_APPROVAL_LABEL,
                        description: "Approve the plan, exit plan mode, and start implementation.",
                    },
                    {
                        label: PLAN_REJECT_LABEL,
                        description: "Reject the plan and stay in plan mode to revise it.",
                    },
                    {
                        label: PLAN_CANCEL_LABEL,
                        description: "Discard the plan and exit plan mode without implementing.",
                    },
                ],
                multiSelect: false,
            },
        ] satisfies AskUserQuestion[],
    };
}

export function createPlanExitTool(
    state: PlanModeState,
    projectDir: string,
    artifactStore?: ArtifactStore,
): AgentHarnessTool<ExecutionToolContext> {
    return {
        name: "planExit",
        label: "planExit",
        description:
            "Exit Plan mode and present the plan document to the user for approval. " +
            "Your plan document has been written and stored at .taco/plans/<slug>.md; calling planExit automatically snapshots and attaches it as a viewable Markdown artifact. " +
            "First call: pass {planSlug} (optional — defaults to the slug from planEnter). " +
            "Second call (user has answered): pass {answers}; planSlug may be omitted.",
        parameters: planExitSchema,
        executionMode: "sequential",
        taco: {
            promptSummary: "Present `.taco/plans/<slug>.md` for user approval and exit plan mode.",
            mutates: false,
            awaitsUser: true,
        },
        async execute(
            toolCallId: string,
            params: PlanExitInput,
            _onUpdate: unknown,
            context?: ExecutionToolContext,
            invocation?: { invocationId?: string },
            piContext?: Context,
        ): Promise<{
            content: TextContent[];
            details: PlanExitToolDetails;
            terminate?: boolean;
        }> {
            const answers = params.answers;
            const answered = answers !== undefined && Object.keys(answers).length > 0;

            if (!isPlanModeActive(state)) {
                // The exit decision is made by the server
                // (`session.submitAnswers` / `session.exitPlan`), the only
                // channel that can prove a person answered. By the time the
                // model re-invokes this tool with the submitted answers, plan
                // mode is already off. A fresh call without answers is still a
                // misuse.
                if (!answered) {
                    throw new Error("Not in plan mode. Use planEnter first to enter plan mode.");
                }
                const rawChoice = answers[PLAN_APPROVAL_QUESTION];
                const choice = Array.isArray(rawChoice) ? rawChoice[0] : rawChoice;
                if (choice === PLAN_CANCEL_LABEL) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: "Plan cancelled. Exited plan mode. Do not implement the discarded plan; wait for the user's next instruction.",
                            },
                        ],
                        details: { planContent: "", approved: false },
                    };
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: "Plan approved. Exited plan mode.\n\nNext: use taskCreate to break this plan into an executable task list; when the user says 'continue', work through the list, calling taskUpdate on each as you finish.",
                        },
                    ],
                    details: { planContent: "", approved: true },
                };
            }

            if (answered) {
                // Still in plan mode: the user did not approve. Either they
                // rejected, or the model supplied `answers` on its own — the
                // server is the only path that exits plan mode, so a
                // fabricated answer changes nothing.
                return {
                    content: [
                        {
                            type: "text",
                            text: "Plan rejected. Stayed in plan mode — you may revise the plan document and call planExit again.",
                        },
                    ],
                    details: { planContent: "", approved: false },
                };
            }

            // First call: present the plan and ask for approval.
            // slug prefers params.planSlug; falls back to state.currentSlug (from planEnter).
            const slug = params.planSlug ?? state.currentSlug;
            if (!slug) {
                throw new Error("planSlug is required to exit plan mode.");
            }
            const plansDir = getPlansDir(projectDir);
            const planPath = getPlanPath(plansDir, slug);

            let planContent: string;
            try {
                planContent = readFileSync(planPath, "utf-8");
            } catch (_error) {
                throw new Error(
                    `Plan document not found: ${planPath}. You must write the plan document to this path before exiting plan mode.`,
                );
            }

            const tacoCtx = context as TacoToolContext | undefined;
            let artifact: ArtifactSummary | undefined;
            if (
                artifactStore &&
                tacoCtx?.sessionKind === "main" &&
                tacoCtx.workspace &&
                tacoCtx.sessionId
            ) {
                try {
                    const snapshot = await artifactStore.publishPlan({
                        workspace: tacoCtx.workspace,
                        sessionId: tacoCtx.sessionId,
                        invocationId: invocation?.invocationId ?? toolCallId,
                        cwd: projectDir,
                        planPath,
                        title: `Plan: ${slug}`,
                        signal: piContext?.abortSignal,
                    });
                    artifact = snapshot.artifact;
                } catch (error) {
                    log.warn("failed to publish plan artifact", String(error));
                }
            }

            const { text, questions } = buildApprovalQuestion(slug, planContent);
            return {
                content: [{ type: "text", text }],
                details: {
                    questions,
                    planContent,
                    waiting: true,
                    ...(artifact ? { artifact } : {}),
                },
                terminate: true,
            };
        },
    };
}
