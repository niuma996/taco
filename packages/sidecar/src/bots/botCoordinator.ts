/**
 * Bot lifecycle coordinator: owns `BotStore`, keeps live `bot://` runtimes
 * synchronized on profile updates/deletions, clears associations on purge,
 * coordinates idempotent first-use proactive onboarding (`bots.onboard`), and
 * broadcasts `bots.updated` process-level notifications.
 */

import type {
    BotLiveState,
    BotProfile,
    BotReadinessLevel,
    BotsCreateParams,
    BotsDeleteParams,
    BotsDeleteResult,
    BotsGetResult,
    BotsListParams,
    BotsListResult,
    BotsOnboardParams,
    BotsOnboardResult,
    BotsUpdatedParams,
    BotsUpdateParams,
    BotTemplateDefaultJob,
    SessionId,
    SupportedLocale,
    WorkspaceId,
} from "@taco-ai/protocol";
import { asSessionId, MASTER_BOT_ID, makeBotCwd } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import { isHiddenSubagentSession } from "../runtime/session/sessionFacts.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import type { WorkspaceRegistry } from "../server/workspaceRegistry.ts";
import type { WorkspaceAssociationStore } from "../workspace/associationStore.ts";
import { resolveBotDmActivityById } from "./botDmActivity.ts";
import { isBotGroupSessionId } from "./botGroupPaths.ts";
import {
    assessBotReadiness,
    buildBotOnboardingPrompt,
    listBotLocalSkillNames,
} from "./botOnboarding.ts";
import { botDir, isImBridgeSessionId } from "./botPaths.ts";
import { BotStore, BotValidationError } from "./botStore.ts";
import { BotTemplateStore } from "./botTemplateStore.ts";
import { isMasterBot } from "./masterAccessPolicy.ts";

const log = createLogger("bots:coordinator");

export interface BotControl {
    list(params?: BotsListParams): Promise<BotsListResult>;
    get(botId: string): BotsGetResult;
    create(params: BotsCreateParams): Promise<BotsGetResult>;
    update(params: BotsUpdateParams): Promise<BotsGetResult>;
    delete(params: BotsDeleteParams): Promise<BotsDeleteResult>;
    onboard(params: BotsOnboardParams): Promise<BotsOnboardResult>;
}

interface BotOnboardingTurnParams {
    readonly botId: string;
    readonly sessionId: SessionId;
    readonly promptText: string;
    readonly uiLocale?: SupportedLocale;
}

export interface BotCoordinatorDeps {
    readonly store?: BotStore;
    readonly templateStore?: BotTemplateStore;
    readonly workspaces: WorkspaceRegistry;
    readonly associations: WorkspaceAssociationStore;
    readonly ensureWorkspace?: (cwd: WorkspaceId) => Promise<WorkspaceRuntime>;
    readonly disposeWorkspace: (cwd: WorkspaceId) => Promise<void>;
    readonly listGroupSessionIds?: (botId: string) => ReadonlySet<SessionId>;
    readonly onBotDeleted?: (botId: string) => Promise<void>;
    readonly instantiateDefaultJobs?: (
        botId: string,
        jobs: readonly BotTemplateDefaultJob[],
    ) => Promise<void>;
    readonly disableBotJobs?: (botId: string) => Promise<void>;
    readonly deleteBotJobs?: (botId: string) => Promise<void>;
    readonly resolveMasterWorkspaceRoots?: () => string[];
    readonly runOnboardingTurn?: (params: BotOnboardingTurnParams) => Promise<void>;
    readonly getFallbackDefaults: () => {
        readonly defaultModel?: string | { readonly id: string };
        readonly defaultProvider?: string;
        readonly defaultThinkingLevel?: ThinkingLevel;
    };
    readonly emitBotsUpdated: (params: BotsUpdatedParams) => void;
    readonly getLiveStates?: () => Record<string, BotLiveState>;
}

interface OnboardingInFlight {
    readonly sessionId: SessionId;
    readonly readiness: BotReadinessLevel;
    readonly done: Promise<void>;
}

export class BotCoordinator {
    readonly store: BotStore;
    readonly templateStore: BotTemplateStore;
    readonly control: BotControl;
    private readonly onboardingInFlight = new Map<string, OnboardingInFlight>();
    private readonly onboardingPending = new Map<string, Promise<BotsOnboardResult>>();

    constructor(private readonly deps: BotCoordinatorDeps) {
        this.store = deps.store ?? new BotStore();
        this.templateStore = deps.templateStore ?? new BotTemplateStore();
        this.control = {
            list: async (params) => {
                this.store.ensureMasterSync();
                const bots = this.store.list({ includeArchived: params?.includeArchived });
                const liveStates = this.deps.getLiveStates?.();
                const dmActivityByBotId = await resolveBotDmActivityById(bots, {
                    home: this.store.rootHome(),
                    workspaces: this.deps.workspaces,
                });
                return {
                    bots,
                    ...(liveStates && Object.keys(liveStates).length > 0 ? { liveStates } : {}),
                    dmActivityByBotId,
                };
            },
            get: (botId) => {
                if (botId === MASTER_BOT_ID) this.store.ensureMasterSync();
                return this.store.get(botId);
            },
            create: async (params) => {
                const resolvedTemplate = params.templateId
                    ? this.templateStore.resolve(params.templateId)
                    : undefined;
                const merged = resolvedTemplate
                    ? {
                          ...params,
                          description: params.description ?? resolvedTemplate.summary.description,
                          avatar: params.avatar ?? resolvedTemplate.summary.avatar,
                          agentsMd: params.agentsMd ?? resolvedTemplate.agentsMd,
                          toolsPolicy: {
                              ...resolvedTemplate.summary.defaultToolsPolicy,
                              ...params.toolsPolicy,
                          },
                      }
                    : params;
                const created = await this.store.create(merged);
                if (resolvedTemplate) {
                    this.templateStore.applyAssetsToBotDir(
                        resolvedTemplate,
                        botDir(created.bot.id),
                    );
                    const defaultJobs = resolvedTemplate.summary.defaultJobs;
                    if (
                        defaultJobs &&
                        defaultJobs.length > 0 &&
                        !params.skipDefaultJobs &&
                        this.deps.instantiateDefaultJobs
                    ) {
                        await this.deps
                            .instantiateDefaultJobs(created.bot.id, defaultJobs)
                            .catch((err) => {
                                log.warn(
                                    `failed to instantiate defaultJobs for bot ${created.bot.id}: ${String(err)}`,
                                );
                            });
                    }
                }
                this.deps.emitBotsUpdated({ reason: "created", botId: created.bot.id });
                return created;
            },
            update: async (params) => {
                const updated = await this.store.update(params);
                const key = makeBotCwd(updated.bot.id);
                if (updated.bot.archived) {
                    if (this.deps.workspaces.get(key)) {
                        await this.deps.disposeWorkspace(key);
                    }
                } else {
                    const live = this.deps.workspaces.get(key);
                    if (live) {
                        const defaults = this.deps.getFallbackDefaults();
                        const fallbackModel =
                            typeof defaults.defaultModel === "string"
                                ? defaults.defaultModel
                                : defaults.defaultModel?.id;
                        live.refreshBotProfile(
                            fallbackModel,
                            defaults.defaultProvider,
                            defaults.defaultThinkingLevel,
                        );
                    }
                }
                this.deps.emitBotsUpdated({ reason: "updated", botId: updated.bot.id });
                return updated;
            },
            delete: async (params) => {
                // Reject Master deletion before tearing down the live runtime.
                if (isMasterBot(params.botId)) {
                    throw new BotValidationError("master bot cannot be deleted");
                }
                const key = makeBotCwd(params.botId);
                if (this.deps.workspaces.get(key)) {
                    await this.deps.disposeWorkspace(key);
                }
                const result = await this.store.delete(params);
                if (result.purged) {
                    await this.deps.associations
                        .set({ scope: "workspace", id: key }, { entries: [] })
                        .catch(() => undefined);
                    await this.deps.deleteBotJobs?.(result.botId).catch((err) => {
                        log.warn(
                            `failed to remove scheduled jobs for purged bot ${result.botId}: ${String(err)}`,
                        );
                    });
                    await this.deps.onBotDeleted?.(result.botId).catch(() => undefined);
                } else {
                    // Archiving is reversible: pause scheduled jobs so they do not fail into
                    // BotNotFoundError, while preserving group memberships and IM bindings.
                    await this.deps.disableBotJobs?.(result.botId).catch((err) => {
                        log.warn(
                            `failed to disable scheduled jobs for archived bot ${result.botId}: ${String(err)}`,
                        );
                    });
                }
                this.deps.emitBotsUpdated({ reason: "deleted", botId: result.botId });
                return result;
            },
            onboard: (params) => this.onboardBot(params),
        };
    }

    /** Synchronous profile lookup for `WorkspaceFactory` and runtime thunks. */
    getProfileSync(botId: string): BotProfile | undefined {
        if (botId === MASTER_BOT_ID) return this.store.ensureMasterSync();
        return this.store.getProfileSync(botId);
    }

    /** True while `sessionId` is running an active proactive onboarding turn for `botId`. */
    isOnboardingSession(botId: string, sessionId: string): boolean {
        return this.onboardingInFlight.get(botId)?.sessionId === sessionId;
    }

    /** Wait for all background onboarding turns to settle (tests & shutdown). */
    async drainOnboarding(): Promise<void> {
        while (this.onboardingInFlight.size > 0) {
            await Promise.allSettled([...this.onboardingInFlight.values()].map((e) => e.done));
        }
    }

    private onboardBot(params: BotsOnboardParams): Promise<BotsOnboardResult> {
        const existing = this.onboardingPending.get(params.botId);
        if (existing) return existing;
        const promise = this.onboardBotInner(params).finally(() => {
            if (this.onboardingPending.get(params.botId) === promise) {
                this.onboardingPending.delete(params.botId);
            }
        });
        this.onboardingPending.set(params.botId, promise);
        return promise;
    }

    private async onboardBotInner(params: BotsOnboardParams): Promise<BotsOnboardResult> {
        const { botId, uiLocale } = params;
        if (botId === MASTER_BOT_ID) this.store.ensureMasterSync();
        const detail = this.store.get(botId);
        const { bot, agentsMd } = detail;
        if (bot.archived) {
            throw new BotValidationError(`cannot onboard archived bot "${botId}"`);
        }

        const key = makeBotCwd(botId);
        const associations = this.deps.associations.get({ scope: "workspace", id: key }).roots;
        const skillNames = listBotLocalSkillNames(botId, this.store.rootHome());
        const isMaster = isMasterBot(bot);
        const peerBotCount = isMaster
            ? this.store.list({ includeArchived: false }).filter((b) => b.id !== bot.id).length
            : undefined;
        const masterWorkspaceCount = isMaster
            ? (this.deps.resolveMasterWorkspaceRoots?.().length ?? 0)
            : undefined;
        const readinessInput = {
            bot,
            agentsMd,
            skillNames,
            associatedWorkspaces: associations,
            peerBotCount,
            masterWorkspaceCount,
        };
        const assessment = assessBotReadiness(readinessInput);

        // Deduplicate concurrent onboarding triggers for the same bot.
        const inflight = this.onboardingInFlight.get(botId);
        if (inflight) {
            return {
                botId,
                sessionId: inflight.sessionId,
                started: true,
                alreadyOnboarded: false,
                readiness: inflight.readiness,
            };
        }

        const runtime = this.deps.ensureWorkspace
            ? await this.deps.ensureWorkspace(key)
            : undefined;
        if (runtime) {
            const groupSessions = this.deps.listGroupSessionIds?.(botId) ?? new Set<SessionId>();
            const listedSessions = await runtime.listSessions();
            const dmSessions: typeof listedSessions = [];
            for (const s of listedSessions) {
                const sid = asSessionId(s.id);
                if (isBotGroupSessionId(s.id) || groupSessions.has(sid)) continue;
                if (isImBridgeSessionId(s.id)) continue;
                if (bot.peerDmSessionId && s.id === bot.peerDmSessionId) continue;
                if (s.id.startsWith("peer-")) continue;
                const facts = (await runtime.getSessionFacts?.(sid).catch(() => undefined)) ?? {};
                if (isHiddenSubagentSession(facts, s.parentSessionId)) continue;
                dmSessions.push(s);
            }
            // Determine readiness strictly by whether any DM chat history already exists:
            // a completed onboarding greeting or user exchange has at least 2 messages
            // (trigger/user + assistant reply); empty or failed sessions have 0-1.
            const ordered = bot.defaultDmSessionId
                ? [
                      ...dmSessions.filter((s) => s.id === bot.defaultDmSessionId),
                      ...dmSessions.filter((s) => s.id !== bot.defaultDmSessionId),
                  ]
                : dmSessions;
            let existingDmId: SessionId | undefined;
            for (const meta of ordered) {
                const candidateId = asSessionId(meta.id);
                const count = (await runtime.getSessionMessageCount(candidateId)) ?? 0;
                if (count >= 2) {
                    existingDmId = candidateId;
                    break;
                }
            }
            if (existingDmId) {
                if (bot.defaultDmSessionId !== existingDmId || bot.onboardedAt === undefined) {
                    await this.store.setOnboardingState(botId, {
                        defaultDmSessionId: existingDmId,
                        onboardedAt: bot.onboardedAt ?? Date.now(),
                    });
                    this.deps.emitBotsUpdated({ reason: "updated", botId });
                }
                return {
                    botId,
                    sessionId: existingDmId,
                    started: false,
                    alreadyOnboarded: true,
                    readiness: assessment.level,
                };
            }
        } else if (bot.onboardedAt !== undefined && bot.defaultDmSessionId) {
            return {
                botId,
                sessionId: bot.defaultDmSessionId,
                started: false,
                alreadyOnboarded: true,
                readiness: assessment.level,
            };
        } else if (bot.onboardedAt !== undefined && !bot.defaultDmSessionId) {
            const fallbackId = asSessionId(uuidv7());
            await this.store.setOnboardingState(botId, { defaultDmSessionId: fallbackId });
            return {
                botId,
                sessionId: fallbackId,
                started: false,
                alreadyOnboarded: true,
                readiness: assessment.level,
            };
        }

        const sessionId = asSessionId(uuidv7());
        let attached: Awaited<ReturnType<WorkspaceRuntime["attach"]>> | undefined;
        if (runtime) {
            if (!runtime.defaultModel) {
                throw new BotValidationError(
                    "no model configured — select a provider and model in Settings",
                );
            }
            await runtime.createSession(sessionId);
            await runtime.setPlaceholderTitle(sessionId, bot.name).catch(() => undefined);
            attached = await runtime.attach(sessionId);
            runtime.invalidateListCache();
        }
        await this.store.setOnboardingState(botId, { defaultDmSessionId: sessionId });
        this.deps.emitBotsUpdated({ reason: "updated", botId });

        const promptText = buildBotOnboardingPrompt(readinessInput, assessment);
        const runTurn = async (): Promise<void> => {
            try {
                if (this.deps.runOnboardingTurn) {
                    await this.deps.runOnboardingTurn({
                        botId,
                        sessionId,
                        promptText,
                        uiLocale,
                    });
                } else if (attached) {
                    await attached.prompt(promptText, undefined, uiLocale);
                }
                runtime?.invalidateListCache();
                await this.store.setOnboardingState(botId, {
                    defaultDmSessionId: sessionId,
                    onboardedAt: Date.now(),
                });
                this.deps.emitBotsUpdated({ reason: "updated", botId });
            } catch (err) {
                runtime?.invalidateListCache();
                log.warn(
                    `bot onboarding prompt failed (${botId}/${sessionId}): ${
                        err instanceof Error ? err.message : String(err)
                    }`,
                );
                // Clear defaultDmSessionId only if still pointing at this failed attempt
                // so a subsequent open can retry cleanly once credentials/network work.
                const latest = this.store.getProfileSync(botId);
                if (
                    latest &&
                    latest.onboardedAt === undefined &&
                    latest.defaultDmSessionId === sessionId
                ) {
                    await this.store
                        .setOnboardingState(botId, { defaultDmSessionId: null })
                        .catch(() => undefined);
                }
            } finally {
                this.onboardingInFlight.delete(botId);
            }
        };

        const done = runTurn();
        this.onboardingInFlight.set(botId, { sessionId, readiness: assessment.level, done });
        return {
            botId,
            sessionId,
            started: true,
            alreadyOnboarded: false,
            readiness: assessment.level,
        };
    }
}
