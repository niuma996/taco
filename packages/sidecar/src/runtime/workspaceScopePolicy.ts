/**
 * Unified scope policy resolver for `WorkspaceRuntime`.
 *
 * Centralizes `local` / `im` / `bot` policy decisions (associated directory
 * worktree filtering, tool access ceilings, approval refusal rules, subagent
 * and ACP eligibility, IM channel context, and `<associated_workspaces>`
 * rendering mode) so `workspace.ts` stays focused on lifecycle and delegation.
 */

import { resolve } from "node:path";
import {
    type BotProfile,
    deriveImChatType,
    type ImChatType,
    type SessionId,
    type WorkspaceAssociationResolution,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { isImBridgeSessionId } from "../bots/botPaths.ts";
import { currentBotTurnGovernance, resolveEffectiveBotGovernance } from "../bots/botTurnContext.ts";
import { isMasterBot } from "../bots/masterAccessPolicy.ts";
import type { ImWorkspacePolicy } from "../channels/imWorkspacePolicy.ts";
import type { AssociatedWorkspacesContextSnapshot, ImChannelContext } from "../tags/index.ts";
import { containsWorkspacePath, workspaceAccessPath } from "../workspace/pathIdentity.ts";
import { isVirtualScope, type WorkspaceScope } from "../workspace/workspaceScope.ts";
import type { ToolAccessPolicy } from "./toolAssembly.ts";

export interface WorkspaceScopePolicyDeps {
    readonly scope: WorkspaceScope;
    readonly executionCwd: WorkspaceId;
    readonly workspaceKey: WorkspaceId;
    readonly resolveImPolicy: () => ImWorkspacePolicy | undefined;
    readonly resolveBotProfile: () => BotProfile | undefined;
    readonly resolveRawAssociations?: () => WorkspaceAssociationResolution;
    readonly resolveImChannel?: (channelId: string) => ImChannelContext | undefined;
    readonly resolveImChatType?: (workspace: string) => ImChatType | undefined;
    readonly isSessionPlanActive: (sessionId: SessionId) => boolean;
}

export interface WorkspaceScopePolicy {
    readonly isIm: boolean;
    readonly isBotScope: boolean;
    readonly resolveAssociations: () => WorkspaceAssociationResolution;
    readonly resolveToolPolicy: () => ToolAccessPolicy | undefined;
    readonly inheritsManagedGlobalMemory: () => boolean;
    readonly isMasterBot: () => boolean;
    readonly isReadOnlyTurn: () => boolean;
    readonly isUnattendedTurn: () => boolean;
    readonly resolveGovernance: () => ReturnType<typeof resolveEffectiveBotGovernance>;
    readonly resolveUnattendedMode: () => ReturnType<typeof resolveEffectiveBotGovernance>["mode"];
    readonly refuseApprovals: () => false | "im_channel" | "unattended_bot";
    readonly resolveBotIdentity: () =>
        | {
              readonly id: string;
              readonly name: string;
              readonly handle: string;
              readonly description: string;
              readonly isMaster?: boolean;
              readonly unattendedPolicy: NonNullable<BotProfile["toolsPolicy"]["unattendedPolicy"]>;
          }
        | undefined;
    readonly resolveSubagentAccess: () => boolean;
    readonly getImChannelContext: (() => ImChannelContext | undefined) | undefined;
    readonly getModelAssociatedRoots: () => readonly string[];
    readonly getAssociatedWorkspacesContext: (
        sessionId: SessionId,
    ) => AssociatedWorkspacesContextSnapshot;
    readonly getAllowedSubagentCwds: () => readonly string[];
    readonly checkAcpAllowed: (parentSessionId?: SessionId) => string | undefined;
}

export function createWorkspaceScopePolicy(deps: WorkspaceScopePolicyDeps): WorkspaceScopePolicy {
    const isIm = deps.scope.kind === "im";
    const isBotScope = deps.scope.kind === "bot";

    const resolveAssociations = (): WorkspaceAssociationResolution => {
        const resolved = deps.resolveRawAssociations?.() ?? { roots: [], entries: [] };
        if (
            isVirtualScope(deps.scope) ||
            resolve(deps.executionCwd) === resolve(deps.scope.projectRoot)
        ) {
            return resolved;
        }
        const main = workspaceAccessPath(deps.scope.projectRoot);
        const worktree = workspaceAccessPath(deps.executionCwd);
        const keep = (root: string): boolean => {
            const grant = workspaceAccessPath(root);
            // A nested worktree is inside main, but granting that subtree is safe.
            return (
                containsWorkspacePath(worktree, grant) ||
                (!containsWorkspacePath(main, grant) && !containsWorkspacePath(grant, main))
            );
        };
        // Roots and entries are filtered together: an entry whose root is
        // dropped must not keep its grants, or the directory would still
        // contribute configuration.
        const entries = resolved.entries.filter((e) => keep(e.path));
        const roots = resolved.roots.filter(keep);
        return { roots, entries };
    };

    const resolveToolPolicy = (): ToolAccessPolicy | undefined => {
        const im = deps.resolveImPolicy();
        if (im) return { fsTools: im.tools.fsTools, shell: im.tools.shell };
        const bot = deps.resolveBotProfile();
        if (bot) return bot.toolsPolicy;
        return undefined;
    };

    const inheritsManagedGlobalMemory = (): boolean => {
        if (deps.scope.kind === "im") {
            return deps.resolveImPolicy()?.memory?.inheritManagedGlobal ?? false;
        }
        if (deps.scope.kind === "bot") {
            return deps.resolveBotProfile()?.inheritGlobalMemory ?? false;
        }
        return false;
    };

    const resolveGovernance = () => resolveEffectiveBotGovernance(deps.resolveBotProfile());

    const refuseApprovals = (): false | "im_channel" | "unattended_bot" => {
        if (isIm) return "im_channel";
        const gov = resolveGovernance();
        if (gov.mode === "interactive") return false;
        // Only park for desktop approval when this turn is backed by a Work
        // record (delegations & scheduled jobs) so WorkPane shows a waiting
        // jump target; untracked turns (e.g. group turns) refuse immediately
        // instead of stalling for 10 minutes.
        if (gov.mode === "queue-approval" && gov.workTracked) return false;
        return "unattended_bot";
    };

    const resolveBotIdentity = () => {
        const bot = deps.resolveBotProfile();
        return bot
            ? {
                  id: bot.id,
                  name: bot.name,
                  handle: bot.handle,
                  description: bot.description,
                  isMaster: bot.isMaster,
                  unattendedPolicy: bot.toolsPolicy.unattendedPolicy ?? "read-only",
              }
            : undefined;
    };

    // Subagent access is re-resolved on every attach: a delegated run may carry
    // a stricter ceiling than the workspace's own policy, and a bot workspace
    // answers from `toolsPolicy.subagents`.
    const resolveSubagentAccess = (): boolean => {
        const delegated = currentBotTurnGovernance()?.subagents;
        if (delegated !== undefined) return delegated === "allow";
        return resolveToolPolicy()?.subagents !== "deny";
    };

    // For IM workspaces only: resolve the route's channelId to its channel
    // identity plus chatType ("single" | "group") and chatId. Filesystem
    // workspaces yield undefined — the hook is a no-op there.
    const getImChannelContext =
        deps.scope.kind === "im"
            ? (() => {
                  const { route } = deps.scope;
                  return () => {
                      const base = deps.resolveImChannel?.(route.channelId);
                      if (!base) return undefined;
                      return {
                          ...base,
                          chatType:
                              deps.resolveImChatType?.(deps.workspaceKey) ??
                              deriveImChatType(route),
                          chatId: route.chatId,
                      };
                  };
              })()
            : undefined;

    // On IM/bot sessions where both fsTools and shell are denied, withhold
    // filesystem paths from the model while keeping associated-workspace memory intact.
    const getModelAssociatedRoots = (): readonly string[] => {
        const policy = resolveToolPolicy();
        if (policy && policy.fsTools === "deny" && policy.shell === "deny") {
            return [];
        }
        return resolveAssociations().roots;
    };

    // Mode-aware `<associated_workspaces>` rendering: channels receive minimal
    // disambiguated names (`names-only` when fs+shell are denied, `labeled-paths`
    // when tools are enabled) while desktop surfaces keep `paths` unchanged.
    const getAssociatedWorkspacesContext = (
        sessionId: SessionId,
    ): AssociatedWorkspacesContextSnapshot => {
        const allRoots = resolveAssociations().roots;
        if (allRoots.length === 0) return { mode: "paths", roots: [] };
        const policy = resolveToolPolicy();
        const toolsDenied = Boolean(policy && policy.fsTools === "deny" && policy.shell === "deny");
        const isChannelSurface =
            isIm ||
            isImBridgeSessionId(sessionId) ||
            currentBotTurnGovernance()?.origin === "im-bridge";
        if (isChannelSurface) {
            return {
                mode: toolsDenied ? "names-only" : "labeled-paths",
                roots: allRoots,
            };
        }
        return { mode: "paths", roots: toolsDenied ? [] : allRoots };
    };

    const getAllowedSubagentCwds = (): readonly string[] => {
        const policy = resolveToolPolicy();
        if (policy && policy.fsTools === "deny" && policy.shell === "deny") {
            return [deps.executionCwd];
        }
        return [deps.executionCwd, ...resolveAssociations().roots];
    };

    const checkAcpAllowed = (parentSessionId?: SessionId): string | undefined => {
        if (isIm) {
            return "ACP subagents are disabled in IM workspaces because external ACP processes run outside Taco's channel sandbox.";
        }
        if (resolveGovernance().mode !== "interactive") {
            return "ACP subagents are disabled during unattended bot turns.";
        }
        const policy = resolveToolPolicy();
        if (
            policy &&
            (policy.fsTools === "deny" || policy.fsTools === "read-only" || policy.shell === "deny")
        ) {
            return "ACP subagents require full workspace filesystem and shell access under the active tool policy.";
        }
        if (parentSessionId !== undefined && deps.isSessionPlanActive(parentSessionId)) {
            return "ACP subagents are disabled while plan mode is active.";
        }
        return undefined;
    };

    return {
        isIm,
        isBotScope,
        resolveAssociations,
        resolveToolPolicy,
        inheritsManagedGlobalMemory,
        isMasterBot: () => isMasterBot(deps.resolveBotProfile()),
        isReadOnlyTurn: () => resolveGovernance().mode === "read-only",
        isUnattendedTurn: () => resolveGovernance().mode !== "interactive",
        resolveGovernance,
        resolveUnattendedMode: () => resolveGovernance().mode,
        refuseApprovals,
        resolveBotIdentity,
        resolveSubagentAccess,
        getImChannelContext,
        getModelAssociatedRoots,
        getAssociatedWorkspacesContext,
        getAllowedSubagentCwds,
        checkAcpAllowed,
    };
}
