import type { BotProfile, ImConversationEntry, Job } from "@taco-ai/protocol";
import { useCallback, useMemo } from "react";
import type { ConfigModalState } from "../../hooks/useConfigModalState";
import { buildConfigurationTargetOptions } from "../../hooks/useConfigurationScope";
import type { TacoClient } from "../../lib/clients/tacoClient";
import type { WorkspaceMode } from "../../lib/conversationMode";
import { jobDimension } from "../../lib/scheduleModel";
import { SchedulesPane } from "../../views/SchedulesPane";
import type { ScheduleTargets } from "../schedules/scheduleTypes";

interface ConfigurationSchedulesControllerProps {
    client: TacoClient;
    mode: WorkspaceMode;
    targetCwd: string | undefined;
    workspaces: Record<string, unknown>;
    conversations: readonly ImConversationEntry[] | null;
    bots: readonly BotProfile[];
    focusJobId?: string;
    focusSeq?: number;
    focusOpenOverview?: boolean;
    openModal: ConfigModalState["openModal"];
    canLocateTarget: ConfigModalState["canLocateTarget"];
    onOpenSession: (workspace: string, sessionId: string) => void;
    onJumpSection: ConfigModalState["setSection"];
}

export function ConfigurationSchedulesController({
    client,
    mode,
    targetCwd,
    workspaces,
    conversations,
    bots,
    focusJobId,
    focusSeq,
    focusOpenOverview,
    openModal,
    canLocateTarget,
    onOpenSession,
    onJumpSection,
}: ConfigurationSchedulesControllerProps) {
    const targets = useMemo<ScheduleTargets>(
        () =>
            Object.fromEntries(
                (["workspace", "im", "bot"] as const).flatMap((targetMode) =>
                    buildConfigurationTargetOptions({
                        mode: targetMode,
                        activeCwd: targetCwd,
                        workspaces,
                        conversations,
                        bots,
                    }).map((option) => [
                        option.value,
                        { label: option.label, detail: option.detail },
                    ]),
                ),
            ),
        [targetCwd, workspaces, conversations, bots],
    );

    const targetModeFor = useCallback((job: Job): WorkspaceMode | null => {
        if (job.builtin === true) return null;
        const dimension = jobDimension(job);
        return dimension === "builtin" ? null : dimension;
    }, []);

    const canLocateJob = useCallback(
        (job: Job) => {
            const workspace =
                typeof job.args.workspace === "string" ? job.args.workspace : undefined;
            const targetMode = targetModeFor(job);
            return (
                targetMode !== null &&
                workspace !== undefined &&
                canLocateTarget(targetMode, workspace)
            );
        },
        [canLocateTarget, targetModeFor],
    );

    return (
        <SchedulesPane
            key={`${mode}:${targetCwd ?? ""}`}
            client={client}
            mode={mode}
            targetCwd={targetCwd}
            targetLabel={targetCwd ? targets[targetCwd]?.label : undefined}
            targets={targets}
            bot={
                mode === "bot" && targetCwd
                    ? bots.find((bot) => targetCwd === `bot://${bot.id}`)
                    : undefined
            }
            focusJobId={focusJobId}
            focusSeq={focusSeq}
            focusOpenOverview={focusOpenOverview}
            onOpenSession={onOpenSession}
            onJumpSection={onJumpSection}
            canLocateJob={canLocateJob}
            onLocateJob={(job) => {
                const workspace = typeof job.args.workspace === "string" ? job.args.workspace : "";
                const targetMode = targetModeFor(job);
                if (!targetMode || !canLocateJob(job)) return;
                openModal({
                    section: "schedules",
                    mode: targetMode,
                    targetCwd: workspace,
                    focus: { section: "schedules", jobId: job.id },
                });
            }}
        />
    );
}
