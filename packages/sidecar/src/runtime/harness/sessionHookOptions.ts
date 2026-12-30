/**
 * Hook option assembly and auxiliary service construction (memory extractor,
 * title summarizer) extracted from `AttachedSession.create()`.
 */

import { join } from "node:path";
import {
    asSessionId,
    type InstructionsConfig,
    type SessionId,
    type SupportedLocale,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { activeArtifactOutput } from "../../artifacts/artifactOrigin.ts";
import { isBotGroupSessionId } from "../../bots/botGroupPaths.ts";
import { BOT_GROUP_COMPACTION_INSTRUCTIONS } from "../../bots/botGroupPromptFormat.ts";
import { isImBridgeSessionId } from "../../bots/botPaths.ts";
import { currentBotTurnGovernance } from "../../bots/botTurnContext.ts";
import { resolveMasterTacoHomeAccess } from "../../bots/masterAccessPolicy.ts";
import type { CheckpointManager } from "../../checkpoints/manager.ts";
import { tacoHome } from "../../config/tacoHome.ts";
import type { WorkspaceConfigSources } from "../../config/workspaceConfigSources.ts";
import type {
    ContextHookBuckets,
    ToolCallHook,
    ToolResultHookBuckets,
} from "../../extensions/index.ts";
import { harnessContext } from "../../lib/harnessContext.ts";
import { MemoryExtractorImpl, type MemoryStore } from "../../memory/index.ts";
import type { MemoryContextSource, MemoryExtractionGateState } from "../../memory/types.ts";
import type {
    MutationGateUnattendedMode,
    PlanWriteApprover,
} from "../../permissions/mutationGate.ts";
import type { PlanModeState } from "../../plan/planMode.ts";
import type { TacoSkill } from "../../skills/tacoSkill.ts";
import { currentBotGroupTurnContext } from "../../tags/botGroupContext.ts";
import type {
    AssociatedWorkspacesContextSnapshot,
    AvailableBotsSnapshot,
    ImChannelContext,
} from "../../tags/index.ts";
import type { SubagentBudgetState } from "../../tags/subagentBudget.ts";
import type { TaskStore } from "../../tasks/taskTypes.ts";
import type { PinOnceConsumer } from "../compaction/pinOnceConsumer.ts";
import type { LiteScenario } from "../models/liteModel.ts";
import type { AgentLane, Api, Model, Models, Session, ThinkingLevel } from "../pi/types.ts";
import { value } from "../pi/values.ts";
import { MEMORY_EXTRACTION_CURSOR } from "../session/sessionFacts.ts";
import { TitleSummarizer } from "../session/titleSummarizer.ts";
import type { DeferredToolRegistry } from "./deferredToolRegistry.ts";
import type { HookWiringOptions } from "./hookWiring.ts";
import type { SessionToolState } from "./sessionToolState.ts";

const MEMORY_EXTRACTION_GATE = value<MemoryExtractionGateState>("taco.memory.extractionGate");

interface SessionHookAccessors {
    readonly getThinkingLevel: () => ThinkingLevel;
    readonly getExplicitUiLocale: () => SupportedLocale | undefined;
    readonly getInstructionsConfig: () => InstructionsConfig | undefined;
    readonly getSubagentBudget: () => SubagentBudgetState | undefined;
    readonly getTaskStore: () => TaskStore;
    readonly getPlanState: () => PlanModeState;
    readonly getCheckpoints: () => CheckpointManager | undefined;
}

export interface BuildSessionHookOptionsArgs {
    readonly cwd: string;
    readonly session: Session;
    readonly lane: AgentLane;
    readonly models: Models;
    readonly sessionKind: "main" | "subagent";
    readonly isIm?: boolean;
    readonly isBotScope?: boolean;
    readonly isMasterBot?: boolean;
    readonly instructionsInSystemPrompt?: boolean;
    readonly configSources?: WorkspaceConfigSources;
    readonly attachmentsDir: string;
    readonly artifactWorkspace?: WorkspaceId;
    readonly artifactStagingDir?: string;
    readonly toolState: SessionToolState;
    readonly toolRegistry?: DeferredToolRegistry;
    readonly extensionContextHooks?: ContextHookBuckets;
    readonly extensionToolCallHooks?: ToolCallHook[];
    readonly extensionToolResultHooks?: ToolResultHookBuckets;
    readonly getSkills?: () => readonly TacoSkill[];
    readonly memoryStore?: MemoryStore;
    readonly memoryContextStore?: MemoryContextSource;
    readonly getImChannelContext?: () => ImChannelContext | undefined;
    readonly getAvailableBots?: () => AvailableBotsSnapshot | undefined;
    readonly getAssociatedRoots?: () => readonly string[];
    readonly getAssociatedWorkspacesContext?: () => AssociatedWorkspacesContextSnapshot;
    readonly hasSubagentBudget: boolean;
    readonly requestPlanWriteApproval?: PlanWriteApprover;
    readonly resolveUnattendedMode?: () => MutationGateUnattendedMode;
    readonly pinOnceConsumer: PinOnceConsumer;
    readonly accessors: SessionHookAccessors;
}

export function buildSessionHookOptions(args: BuildSessionHookOptionsArgs): HookWiringOptions {
    const { accessors, artifactWorkspace, artifactStagingDir } = args;
    return {
        cwd: args.cwd,
        models: args.models,
        sessionKind: args.sessionKind,
        instructionsInSystemPrompt: args.instructionsInSystemPrompt,
        getThinkingLevel: accessors.getThinkingLevel,
        getUiLocale: accessors.getExplicitUiLocale,
        // Lazy accessor — the workspace holds the resolved InstructionsConfig
        // and re-reads `taco.json` on every settings.write, so the hook
        // picks up hot-reload without re-attaching the session.
        getInstructionsConfig: accessors.getInstructionsConfig,
        configSources: args.configSources,
        // Lazy accessor — yields undefined for non-IM workspaces; the
        // im_channel hook injects nothing there. Attach the current
        // Taco sessionId so the model knows its own session identity.
        ...(args.getImChannelContext
            ? {
                  getImChannelContext: () => {
                      const ctx = args.getImChannelContext?.();
                      return ctx
                          ? { ...ctx, sessionId: ctx.sessionId ?? args.session.metadata.id }
                          : undefined;
                  },
              }
            : {}),
        ...(args.sessionKind === "main" && args.getAvailableBots
            ? { getAvailableBots: args.getAvailableBots }
            : {}),
        ...(args.sessionKind === "main"
            ? {
                  getImReplyGuidance: async () => {
                      const mode: "im" | "im-bridge" | undefined = args.isIm
                          ? "im"
                          : isImBridgeSessionId(args.session.metadata.id) ||
                              currentBotTurnGovernance()?.origin === "im-bridge" ||
                              currentBotGroupTurnContext()?.causalTag?.startsWith("im:")
                            ? "im-bridge"
                            : undefined;
                      if (!mode) return undefined;
                      const { activeNames } = await args.toolState.read();
                      return {
                          mode,
                          hasAgent: activeNames.includes("agent"),
                          hasPublishArtifact: activeNames.includes("publishArtifact"),
                      };
                  },
              }
            : {}),
        // Lazy accessor — yields the active turn's relative artifact
        // output directory while an authorized IM turn is running.
        ...(artifactWorkspace
            ? {
                  getArtifactOutputDir: () =>
                      activeArtifactOutput(artifactWorkspace, args.session.metadata.id),
              }
            : {}),
        // The workspace's associated directories — the `<associated_workspaces>`
        // tag names them for the model.
        getAssociatedRoots: args.getAssociatedRoots,
        getAssociatedWorkspacesContext: args.getAssociatedWorkspacesContext,
        // Session-private artifact staging dir for local main sessions so
        // visual HTML reports can be written without dirtying the workspace.
        ...(artifactStagingDir ? { getArtifactStagingDir: () => artifactStagingDir } : {}),
        resolveExtensionFileAccess: args.toolRegistry?.resolveExtensionFileAccess,
        extensionContextHooks: args.extensionContextHooks,
        extensionToolCallHooks: args.extensionToolCallHooks,
        extensionToolResultHooks: args.extensionToolResultHooks,
        getSkills: args.getSkills,
        memoryStore: args.memoryContextStore ?? args.memoryStore,
        getActiveTasksState: () => {
            const planState = accessors.getPlanState();
            return {
                store: accessors.getTaskStore(),
                planActive: planState.active,
                planState,
            };
        },
        // A subagent session's run budget. Read through the handle so
        // a resumed run's replacement thunk is seen without re-attach.
        ...(args.hasSubagentBudget ? { getSubagentBudget: accessors.getSubagentBudget } : {}),
        // Same root the tools resolve against — write/edit targets must stay
        // inside it, and plan mode refuses mutations at dispatch.
        mutationGateRoot: args.cwd,
        // Skill and agent authoring writes to $TACO_HOME. Granted to
        // local main sessions only: an IM session is driven by a third
        // party, and a subagent acts without the user watching. A
        // skill or agent written here enters every later session's
        // system prompt, which is why it is not handed out more widely.
        // $TACO_HOME itself (taco.json) stays out of reach.
        mutationGateExtraWriteRoots:
            args.sessionKind === "main" && !args.isIm
                ? args.isMasterBot
                    ? resolveMasterTacoHomeAccess().writableRoots
                    : !args.isBotScope
                      ? [join(tacoHome(), "skills"), join(tacoHome(), "agents")]
                      : undefined
                : undefined,
        mutationGateAcpProtectedAgentsDir: join(tacoHome(), "agents"),
        mutationGatePlanSafeWriteRoots: artifactStagingDir ? [artifactStagingDir] : undefined,
        // The workspace's associated directories — they widen the set
        // of directories a write may target and a shell command may
        // `cd` into. Subagents inherit them: the grant belongs to the
        // workspace, not to one session.
        getMutationGateAssociatedRoots: args.getAssociatedRoots,
        // Both IM and bot conversations can be driven by third parties
        // or unattended triggers, so their reads are fenced to the
        // workspace's own directory plus explicitly associated roots.
        // Master Bot additionally receives tiered `$TACO_HOME` access
        // (sessions/bots/groups/work/policies read-only; workspace/skills/agents/memory writable)
        // while credential files (`taco.json`, `channels/`) stay fenced out.
        mutationGateReadRoots:
            args.isIm || args.isBotScope
                ? {
                      primary: args.cwd,
                      getAssociated: args.getAssociatedRoots,
                      extra: [
                          args.attachmentsDir,
                          ...(artifactStagingDir ? [artifactStagingDir] : []),
                          ...(args.isMasterBot
                              ? (() => {
                                    const access = resolveMasterTacoHomeAccess();
                                    return [...access.writableRoots, ...access.readOnlyPaths];
                                })()
                              : []),
                      ],
                  }
                : undefined,
        // Plan mode's one escape hatch: the user approves a write
        // outside the plan document through the desktop prompt.
        requestPlanWriteApproval: args.requestPlanWriteApproval,
        resolveUnattendedMode: args.resolveUnattendedMode,
        checkpointManager: accessors.getCheckpoints(),
        // Passed through, not currently read: keeps the pinOnce wiring
        // live end-to-end so a future pinOnce tag only touches its hook.
        pinOnceConsumer: args.pinOnceConsumer,
        ...(isBotGroupSessionId(args.session.metadata.id)
            ? { defaultCompactionInstructions: BOT_GROUP_COMPACTION_INSTRUCTIONS }
            : {}),
        fingerprintKey: `${args.session.metadata.id}:${args.lane.name}`,
    };
}

export function createSessionAuxiliaryServices(args: {
    readonly session: Session;
    readonly models: Models;
    readonly model: Model<Api>;
    readonly sessionKind: "main" | "subagent";
    readonly isIm?: boolean;
    readonly memoryStore?: MemoryStore;
    readonly setSummaryTitle?: (sessionId: SessionId, name: string) => Promise<boolean>;
    readonly getLiteModel?: (scenario: LiteScenario) => Model<Api> | undefined;
}): {
    readonly memoryExtractor: MemoryExtractorImpl | undefined;
    readonly titleSummarizer: TitleSummarizer | undefined;
} {
    // Main sessions only: subagents share the injected memory context, but
    // their task-specific transcripts must not create target memories.
    // IM extraction writes to that channel's own partition; inherited layers
    // remain read-only through the current store.
    const memoryExtractor =
        args.memoryStore?.enabled && args.sessionKind === "main"
            ? new MemoryExtractorImpl(
                  args.models,
                  args.model,
                  args.memoryStore,
                  args.session.metadata.id,
                  () => args.getLiteModel?.("memory"),
                  {
                      read: async () =>
                          (await args.session.getValue(MEMORY_EXTRACTION_CURSOR, harnessContext))
                              ?.value,
                      write: async (entryId) => {
                          await args.session.setValue(
                              MEMORY_EXTRACTION_CURSOR,
                              entryId,
                              harnessContext,
                          );
                      },
                      readGate: async () =>
                          (await args.session.getValue(MEMORY_EXTRACTION_GATE, harnessContext))
                              ?.value,
                      writeGate: async (state) => {
                          await args.session.setValue(
                              MEMORY_EXTRACTION_GATE,
                              state,
                              harnessContext,
                          );
                      },
                  },
              )
            : undefined;

    // Build title summarizer: main sessions only (subagent titles are
    // never shown — session.list hides them) and non-IM (IM sessions
    // display the peer/chat identity, not `pi.session.name`).
    const titleSummarizer =
        args.setSummaryTitle && args.sessionKind === "main" && !args.isIm
            ? new TitleSummarizer(
                  args.models,
                  args.model,
                  asSessionId(args.session.metadata.id),
                  args.setSummaryTitle,
                  () => args.getLiteModel?.("title"),
              )
            : undefined;

    return { memoryExtractor, titleSummarizer };
}
