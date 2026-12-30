/**
 * Bot-to-local-workspace managed delegation service (`botDelegateToWorkspace`).
 *
 * Orchestrates executing a self-contained task inside an authorized local
 * project's real `WorkspaceRuntime` (optionally in an isolated linked Git
 * worktree), tracked in the process `Work` ledger (`kind: "delegation"`), and
 * governed by the calling bot's `unattendedPolicy`.
 */

import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
    asSessionId,
    asWorkspaceId,
    BOT_CWD_PREFIX,
    type BotLiveState,
    type BotProfile,
    IM_CWD_PREFIX,
    type SessionId,
    type WorkSummary,
    type WorkspaceId,
    type WorktreeBase,
} from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { textBlocks } from "../lib/textBlocks.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import {
    resolveWaitingInteraction,
    type WaitingInteraction,
} from "../runtime/session/waitingInteraction.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { tagWrap } from "../tags/builder.ts";
import type { StartDelegationWorkArgs } from "../work/workController.ts";
import type { WorkRecord } from "../work/workTypes.ts";
import { containsWorkspacePath, workspaceAccessPath } from "../workspace/pathIdentity.ts";
import { deriveBotSlug } from "./botPaths.ts";
import { withBotTurnGovernance } from "./botTurnContext.ts";
import { isMasterBot } from "./masterAccessPolicy.ts";

const log = createLogger("bots:delegation");

const SUMMARY_MAX_CHARS = 1200;

export interface BotDelegateToWorkspaceParams {
    readonly sourceBotId: string;
    readonly sourceSessionId?: SessionId;
    readonly workspace: string;
    readonly title: string;
    readonly task: string;
    readonly background?: boolean;
    readonly isolateWorktree?: boolean;
    readonly worktreeName?: string;
    readonly worktreeBase?: WorktreeBase;
    readonly signal?: AbortSignal;
}

export interface BotDelegateToWorkspaceResult {
    readonly workId: string;
    readonly status: "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted";
    readonly workspace: string;
    readonly sessionId: SessionId;
    readonly worktreeBranch?: string;
    readonly background: boolean;
    readonly output?: string;
    readonly error?: string;
}

export interface BotDelegationWorkAdapter {
    startDelegation(args: StartDelegationWorkArgs): Promise<WorkRecord>;
    executeDelegation(
        work: WorkRecord,
        run: () => Promise<{
            readonly outcome: "completed" | "error" | "aborted";
            readonly resultText: string;
            readonly reason?: string;
            readonly waiting?: WaitingInteraction;
        }>,
    ): Promise<WorkRecord | undefined>;
    /** Read one ledger record (powers the `botWorkStatus` bot tool). */
    get?(
        workId: string,
    ): Promise<{ readonly work: WorkSummary | null; readonly resultText?: string }>;
    /** Cancel one ledger record; `attemptId` guards against stale cancels. */
    cancel?(
        workId: string,
        attemptId: string,
    ): Promise<{ readonly outcome: string; readonly newlyRequested: boolean }>;
}

export interface BotDelegationBackgroundSettlement {
    readonly sourceBotId: string;
    readonly sourceSessionId?: SessionId;
    readonly result: BotDelegateToWorkspaceResult;
}

export interface BotDelegationServiceDeps {
    getBotProfile(botId: string): BotProfile | undefined;
    resolveBotAssociatedRoots(botId: string): readonly string[];
    resolveMasterLocalWorkspaceRoots(): readonly string[];
    ensureWorkspace(cwd: WorkspaceId): Promise<WorkspaceRuntime>;
    createWorktree?: (
        cwd: string,
        name: string,
        base?: WorktreeBase,
    ) => Promise<{ readonly path: string; readonly branch: string }>;
    removeWorktree?: (cwd: string, path: string) => Promise<void>;
    getWork?: () => BotDelegationWorkAdapter | undefined;
    onBackgroundSettled?: (settlement: BotDelegationBackgroundSettlement) => Promise<void> | void;
    onDelegationStatus?: (
        botId: string,
        workId: string,
        state: BotLiveState,
        error?: string,
    ) => void;
}

function isExistingDirectory(targetPath: string): boolean {
    try {
        return statSync(targetPath).isDirectory();
    } catch {
        return false;
    }
}

function formatDelegationPrompt(args: {
    bot?: BotProfile;
    botId: string;
    workId?: string;
    worktreeBranch?: string;
    task: string;
}): string {
    const sender = args.bot ? `${args.bot.name} (@${args.bot.handle})` : args.botId;
    const headerLines = [
        `Delegated by bot: ${sender}`,
        ...(args.workId ? [`Work ID: ${args.workId}`] : []),
        ...(args.worktreeBranch
            ? [
                  `Isolated Git worktree branch: ${args.worktreeBranch}. Execute changes inside this checkout; do not create another worktree.`,
              ]
            : []),
        "Complete the task accurately within this workspace and return a concise summary of findings, changes, and verification.",
    ];
    return `${tagWrap("bot_delegation", headerLines.join("\n"))}\n\n${args.task}`;
}

function deriveWorktreeSlug(worktreeName: string | undefined, title: string): string {
    const base = deriveBotSlug(worktreeName?.trim() || title.trim() || "delegation");
    const suffix = randomBytes(2).toString("hex");
    return `${base.slice(0, 48)}-${suffix}`;
}

export class BotDelegationService {
    private readonly activeBackground = new Set<AbortController>();

    constructor(private readonly deps: BotDelegationServiceDeps) {}

    /** Abort any in-flight background delegations during server shutdown. */
    stop(): void {
        for (const controller of this.activeBackground) {
            controller.abort();
        }
        this.activeBackground.clear();
    }

    /** Authorize and delegate a task to a local workspace (sync or background). */
    async delegate(params: BotDelegateToWorkspaceParams): Promise<BotDelegateToWorkspaceResult> {
        const rawWorkspace = params.workspace.trim();
        if (
            rawWorkspace.length === 0 ||
            rawWorkspace.startsWith(BOT_CWD_PREFIX) ||
            rawWorkspace.startsWith(IM_CWD_PREFIX) ||
            !isAbsolute(rawWorkspace)
        ) {
            throw new Error(
                `botDelegateToWorkspace requires an absolute local workspace directory path, got "${params.workspace}"`,
            );
        }
        const normalizedTarget = resolve(rawWorkspace);
        if (!isExistingDirectory(normalizedTarget)) {
            throw new Error(`target workspace directory does not exist: ${normalizedTarget}`);
        }

        const botProfile = this.deps.getBotProfile(params.sourceBotId);
        if (!botProfile || botProfile.archived) {
            throw new Error(`bot "${params.sourceBotId}" is unavailable and cannot delegate.`);
        }
        // Delegation never escalates past the calling bot's own ceilings, but
        // it no longer hard-requires shell/subagent access: a read-only bot
        // (e.g. a research persona) may delegate a read-only analysis, and the
        // delegated session inherits its governance — write clamp (below) and
        // the subagents ceiling carried in the turn context — instead of
        // gaining a full-capability workspace.
        if (botProfile.toolsPolicy.fsTools === "deny") {
            throw new Error(
                `bot "${params.sourceBotId}" has fsTools disabled and cannot delegate workspace tasks.`,
            );
        }
        const allowedRoots = this.resolveAuthorizedRoots(params.sourceBotId, botProfile);
        const targetAccess = workspaceAccessPath(normalizedTarget);
        const authorized = allowedRoots.some((root) =>
            containsWorkspacePath(workspaceAccessPath(root), targetAccess),
        );
        if (!authorized) {
            throw new Error(
                `workspace "${normalizedTarget}" is not authorized for bot "${params.sourceBotId}". Associate the directory with this bot before delegating.`,
            );
        }

        const title = params.title.trim() || params.task.trim().slice(0, 60) || "Delegated task";
        let executionWorkspace = normalizedTarget;
        let worktreeBranch: string | undefined;
        let createdWorktreePath: string | undefined;

        if (params.isolateWorktree) {
            if (!this.deps.createWorktree) {
                throw new Error("Git worktree isolation is not available in this sidecar runtime");
            }
            const slug = deriveWorktreeSlug(params.worktreeName, title);
            const created = await this.deps.createWorktree(
                normalizedTarget,
                slug,
                params.worktreeBase,
            );
            executionWorkspace = created.path;
            worktreeBranch = created.branch;
            createdWorktreePath = created.path;
        }

        let runtime: WorkspaceRuntime;
        let targetSessionId: SessionId;
        const workAdapter = this.deps.getWork?.();
        let work: WorkRecord | undefined;
        try {
            runtime = await this.deps.ensureWorkspace(asWorkspaceId(executionWorkspace));
            targetSessionId = asSessionId(uuidv7());
            await runtime.createSession(targetSessionId);
            await runtime.setPlaceholderTitle(targetSessionId, title).catch(() => undefined);
            work = workAdapter
                ? await workAdapter.startDelegation({
                      sourceEventId: `delegation:${params.sourceBotId}:${targetSessionId}`,
                      title,
                      workspace: executionWorkspace,
                      sessionId: targetSessionId,
                      sourceBotId: params.sourceBotId,
                      ...(params.sourceSessionId !== undefined
                          ? { sourceSessionId: params.sourceSessionId }
                          : {}),
                      ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
                  })
                : undefined;
        } catch (setupErr) {
            if (createdWorktreePath && this.deps.removeWorktree) {
                await this.deps
                    .removeWorktree(normalizedTarget, createdWorktreePath)
                    .catch((cleanupErr) => {
                        log.warn(
                            `failed to clean up worktree ${createdWorktreePath} after setup failure: ${String(cleanupErr)}`,
                        );
                    });
            }
            throw setupErr;
        }
        const workId = work?.workId ?? `delegation-${targetSessionId}`;
        // Clamp delegated write capability to "read-only" whenever the bot's own fsTools is read-only.
        const unattendedPolicy =
            botProfile?.toolsPolicy.fsTools === "read-only"
                ? "read-only"
                : (botProfile?.toolsPolicy.unattendedPolicy ?? "read-only");

        const executeTurn = async (
            runSignal?: AbortSignal,
        ): Promise<BotDelegateToWorkspaceResult> => {
            const promptText = formatDelegationPrompt({
                bot: botProfile,
                botId: params.sourceBotId,
                workId,
                worktreeBranch,
                task: params.task,
            });
            const invoke = async (): Promise<{
                readonly outcome: "completed" | "error" | "aborted";
                readonly resultText: string;
                readonly reason?: string;
                readonly waiting?: WaitingInteraction;
            }> => {
                try {
                    const attached = await runtime.attach(targetSessionId);
                    const reply = await attached.prompt(
                        promptText,
                        undefined,
                        undefined,
                        runSignal,
                    );
                    const output =
                        reply.role === "assistant"
                            ? textBlocks(reply.content).join("\n").trim()
                            : "";
                    const waiting = resolveWaitingInteraction(reply, targetSessionId);
                    if (waiting) {
                        return { outcome: "completed", resultText: output, waiting };
                    }
                    if (runSignal?.aborted) {
                        return { outcome: "aborted", resultText: output, reason: "aborted" };
                    }
                    return { outcome: "completed", resultText: output };
                } catch (err) {
                    const aborted =
                        runSignal?.aborted === true ||
                        (err instanceof Error && err.name === "AbortError");
                    const message = err instanceof Error ? err.message : String(err);
                    return {
                        outcome: aborted ? "aborted" : "error",
                        resultText: "",
                        reason: message,
                    };
                } finally {
                    runtime.invalidateListCache();
                }
            };

            let settledOutcome: "completed" | "waiting" | "failed" | "cancelled" | "interrupted" =
                "completed";
            let outputText = "";
            let errorMessage: string | undefined;

            this.deps.onDelegationStatus?.(params.sourceBotId, workId, "thinking");
            try {
                await withBotTurnGovernance(
                    {
                        origin: "delegation",
                        botId: params.sourceBotId,
                        unattendedPolicy,
                        // Propagate the caller's subagent ceiling so the
                        // delegated workspace session cannot mount the
                        // session-level `agent` tools a deny-policy bot would
                        // never see on its own runtime.
                        subagents: botProfile?.toolsPolicy.subagents,
                        workTracked: work !== undefined,
                    },
                    async () => {
                        if (work && workAdapter) {
                            const settled = await workAdapter.executeDelegation(work, async () => {
                                const res = await invoke();
                                outputText = res.resultText;
                                errorMessage = res.reason;
                                if (res.waiting) settledOutcome = "waiting";
                                else if (res.outcome === "aborted") settledOutcome = "cancelled";
                                else if (res.outcome === "error") settledOutcome = "failed";
                                else settledOutcome = "completed";
                                return res;
                            });
                            if (settled?.status === "cancelled") settledOutcome = "cancelled";
                            else if (settled?.status === "interrupted")
                                settledOutcome = "interrupted";
                            else if (settled?.status === "waiting") settledOutcome = "waiting";
                            else if (settled?.status === "failed") settledOutcome = "failed";
                        } else {
                            const res = await invoke();
                            outputText = res.resultText;
                            errorMessage = res.reason;
                            if (res.waiting) settledOutcome = "waiting";
                            else if (res.outcome === "aborted") settledOutcome = "cancelled";
                            else if (res.outcome === "error") settledOutcome = "failed";
                            else settledOutcome = "completed";
                        }
                    },
                );
            } finally {
                // `settledOutcome` is reassigned inside the async callback above; widen so TS sees all variants.
                const finalOutcome: string = settledOutcome;
                if (finalOutcome === "failed") {
                    this.deps.onDelegationStatus?.(
                        params.sourceBotId,
                        workId,
                        "error",
                        errorMessage,
                    );
                } else {
                    this.deps.onDelegationStatus?.(params.sourceBotId, workId, "idle");
                }
            }

            if (
                createdWorktreePath &&
                this.deps.removeWorktree &&
                settledOutcome !== "completed" &&
                settledOutcome !== "waiting"
            ) {
                await this.deps
                    .removeWorktree(normalizedTarget, createdWorktreePath)
                    .catch((cleanupErr) => {
                        log.warn(
                            `failed to clean up worktree ${createdWorktreePath} after ${settledOutcome} delegation: ${String(cleanupErr)}`,
                        );
                    });
            }

            return {
                workId,
                status: settledOutcome,
                workspace: executionWorkspace,
                sessionId: targetSessionId,
                ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
                background: params.background === true,
                ...(outputText.length > 0 ? { output: outputText } : {}),
                ...(errorMessage !== undefined ? { error: errorMessage } : {}),
            };
        };

        if (params.background) {
            const controller = new AbortController();
            this.activeBackground.add(controller);
            void executeTurn(controller.signal)
                .then(async (result) => {
                    try {
                        await this.deps.onBackgroundSettled?.({
                            sourceBotId: params.sourceBotId,
                            sourceSessionId: params.sourceSessionId,
                            result,
                        });
                    } catch (notifyErr) {
                        log.warn(
                            `background delegation notice delivery failed (${workId}): ${String(notifyErr)}`,
                        );
                    }
                })
                .catch((err) => {
                    log.warn(`background delegation ${workId} failed: ${String(err)}`);
                })
                .finally(() => {
                    this.activeBackground.delete(controller);
                });

            return {
                workId,
                status: "running",
                workspace: executionWorkspace,
                sessionId: targetSessionId,
                ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
                background: true,
            };
        }

        return executeTurn(params.signal);
    }

    private resolveAuthorizedRoots(botId: string, _profile: BotProfile | undefined): string[] {
        const roots = [...this.deps.resolveBotAssociatedRoots(botId)];
        if (isMasterBot(botId)) {
            roots.push(...this.deps.resolveMasterLocalWorkspaceRoots());
        }
        return roots.filter((r) => isAbsolute(r) && isExistingDirectory(r));
    }
}

function buildDelegationDetailLines(
    result: BotDelegateToWorkspaceResult,
    includeSessionAndHeading: boolean,
): string[] {
    const excerpt = result.output
        ? result.output.length > SUMMARY_MAX_CHARS
            ? `${result.output.slice(0, SUMMARY_MAX_CHARS)}…`
            : result.output
        : undefined;
    return [
        `Workspace: ${result.workspace}`,
        ...(includeSessionAndHeading ? [`Session: ${result.sessionId}`] : []),
        ...(result.worktreeBranch ? [`Worktree branch: ${result.worktreeBranch}`] : []),
        ...(result.error ? [`Error: ${result.error}`] : []),
        ...(excerpt ? ["", ...(includeSessionAndHeading ? ["Summary:", excerpt] : [excerpt])] : []),
    ];
}

/** Build a compact text notification injected back into a bot DM when a background delegation settles. */
export function formatDelegationSettlementNotice(result: BotDelegateToWorkspaceResult): string {
    const lines = [
        `Delegated task (${result.workId}) finished with status: ${result.status}.`,
        ...buildDelegationDetailLines(result, true),
    ];
    return tagWrap("bot_delegation_result", lines.join("\n"));
}

/** Plain-text summary for public group timelines (never emits raw XML tags). */
export function formatDelegationGroupNotice(
    sourceBotId: string,
    result: BotDelegateToWorkspaceResult,
): string {
    const lines = [
        `[Background task · @${sourceBotId}] Status: ${result.status} (Work: ${result.workId})`,
        ...buildDelegationDetailLines(result, false),
    ];
    return lines.join("\n");
}
