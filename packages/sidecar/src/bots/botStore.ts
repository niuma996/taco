/**
 * File-backed store for first-class bots under `$TACO_HOME/bots/<botId>/`.
 *
 * Uses atomic JSON/text writes and a `SerialChain` for mutations; reads go
 * straight to disk so external or concurrent edits never serve stale state.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type {
    BotChannelOutboundPolicy,
    BotProfile,
    BotsCreateParams,
    BotsDeleteParams,
    BotsDeleteResult,
    BotsGetResult,
    BotsUpdateParams,
    BotToolsPolicy,
    BotUnattendedPolicy,
} from "@taco-ai/protocol";
import {
    BOT_CHANNEL_OUTBOUND_MODES,
    BOT_UNATTENDED_POLICIES,
    ErrorCodes,
    isValidBotAvatar,
    isValidBotId,
    MASTER_BOT_ID,
    makeBotCwd,
} from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { DomainError } from "../lib/domainError.ts";
import { createLogger } from "../lib/logger.ts";
import {
    writeJsonAtomic,
    writeJsonAtomicSync,
    writeTextAtomic,
    writeTextAtomicSync,
} from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import { checkpointStoragePaths, memoryProjectDir } from "../workspace/storagePaths.ts";
import {
    botAgentsMdPath,
    botConfigPath,
    botDir,
    botSessionsRoot,
    botsRoot,
    botWorkspaceSubdir,
    deriveBotSlug,
    normalizeBotHandle,
} from "./botPaths.ts";
import { isMasterBot } from "./masterAccessPolicy.ts";

const log = createLogger("bots:store");

const DEFAULT_BOT_TOOLS_POLICY: BotToolsPolicy = {
    fsTools: "allow",
    shell: "allow",
    subagents: "allow",
    unattendedPolicy: "read-only",
};

const MASTER_DEFAULT_TOOLS_POLICY: BotToolsPolicy = {
    fsTools: "allow",
    shell: "allow",
    subagents: "allow",
    unattendedPolicy: "allow-scoped",
};

export class BotNotFoundError extends DomainError {
    constructor(readonly botId: string) {
        super(ErrorCodes.NotFound, `Bot not found: ${botId}`);
    }
}

export class BotConflictError extends DomainError {
    constructor(message: string) {
        super(ErrorCodes.IdConflict, message);
    }
}

export class BotValidationError extends DomainError {
    constructor(message: string) {
        super(ErrorCodes.InvalidParams, message);
    }
}

export interface BotStoreOptions {
    /** Overrides `$TACO_HOME`. Tests point this at a temp directory. */
    readonly home?: string;
}

function defaultAgentsMd(name: string, description: string): string {
    const desc = description.trim();
    const lines = [`# ${name}`, ""];
    if (desc.length > 0) {
        lines.push(desc, "");
    }
    lines.push(
        "## Guidelines",
        "",
        "- Act consistently with your role and responsibilities.",
        "- Keep replies focused, accurate, and actionable.",
        "",
    );
    return lines.join("\n");
}

function defaultMasterAgentsMd(): string {
    return [
        "# Master",
        "",
        "You are Taco's global Master Bot — the sole top-level coordinator with visibility across all workspaces, peer bots, bot groups, and IM directories.",
        "",
        "## Responsibilities",
        "",
        "- Coordinate tasks across local project workspaces, peer bots (`botListPeers` / `botSendMessage` / `botSendToGroup`), and IM artifacts/directories.",
        "- Delegate specialized work to peer bots or subagents when appropriate, and synthesize clear outcomes for the user.",
        "- In group chats without an explicit @mention, stay silent via `groupNoReply` unless high-level coordination is needed.",
        "",
    ].join("\n");
}

function isBotProfile(value: unknown): value is BotProfile {
    if (!value || typeof value !== "object") return false;
    const raw = value as Record<string, unknown>;
    if (typeof raw.id !== "string" || !isValidBotId(raw.id)) return false;
    if (typeof raw.name !== "string" || raw.name.trim().length === 0) return false;
    if (typeof raw.handle !== "string" || raw.handle.trim().length === 0) return false;
    if (typeof raw.description !== "string") return false;
    if (!raw.toolsPolicy || typeof raw.toolsPolicy !== "object") return false;
    const policy = raw.toolsPolicy as Record<string, unknown>;
    if (policy.fsTools !== "allow" && policy.fsTools !== "read-only" && policy.fsTools !== "deny") {
        return false;
    }
    if (policy.shell !== "allow" && policy.shell !== "deny") return false;
    if (policy.subagents !== "allow" && policy.subagents !== "deny") return false;
    if (
        policy.unattendedPolicy !== undefined &&
        !(BOT_UNATTENDED_POLICIES as readonly string[]).includes(String(policy.unattendedPolicy))
    ) {
        return false;
    }
    if (policy.channels !== undefined) {
        if (!policy.channels || typeof policy.channels !== "object") return false;
        const ch = policy.channels as Record<string, unknown>;
        if (!(BOT_CHANNEL_OUTBOUND_MODES as readonly string[]).includes(String(ch.mode))) {
            return false;
        }
        if (
            ch.allowedChannels !== undefined &&
            (!Array.isArray(ch.allowedChannels) ||
                !ch.allowedChannels.every((c) => typeof c === "string" && c.trim().length > 0))
        ) {
            return false;
        }
        if (
            ch.allowedRoutes !== undefined &&
            (!Array.isArray(ch.allowedRoutes) || !ch.allowedRoutes.every((r) => isValidImRoute(r)))
        ) {
            return false;
        }
    }
    return true;
}

function isValidImRoute(raw: unknown): boolean {
    if (!raw || typeof raw !== "object") return false;
    const r = raw as Record<string, unknown>;
    return (
        typeof r.channelId === "string" &&
        r.channelId.trim().length > 0 &&
        typeof r.peerId === "string" &&
        r.peerId.trim().length > 0 &&
        typeof r.chatId === "string" &&
        r.chatId.trim().length > 0
    );
}

function normalizeChannelsPolicy(
    input: BotChannelOutboundPolicy | undefined,
    existing?: BotChannelOutboundPolicy,
): BotChannelOutboundPolicy | undefined {
    if (!input) return undefined;
    if (input.mode === "deny") return { mode: "deny" };
    const rawChannels =
        input.allowedChannels !== undefined
            ? input.allowedChannels
            : existing?.mode === "allowlist"
              ? (existing.allowedChannels ?? [])
              : [];
    const allowedChannels = [...new Set(rawChannels.map((id) => id.trim()).filter(Boolean))];
    const rawRoutes =
        input.allowedRoutes !== undefined
            ? input.allowedRoutes
            : existing?.mode === "allowlist"
              ? (existing.allowedRoutes ?? [])
              : [];
    const seenRoutes = new Set<string>();
    const allowedRoutes: Array<{ channelId: string; peerId: string; chatId: string }> = [];
    for (const r of rawRoutes) {
        const channelId = r.channelId.trim();
        const peerId = r.peerId.trim();
        const chatId = r.chatId.trim();
        if (!channelId || !peerId || !chatId) continue;
        const key = `${channelId}\0${peerId}\0${chatId}`;
        if (seenRoutes.has(key)) continue;
        seenRoutes.add(key);
        allowedRoutes.push({ channelId, peerId, chatId });
    }
    return {
        mode: "allowlist",
        ...(allowedChannels.length > 0 ? { allowedChannels } : {}),
        ...(allowedRoutes.length > 0 ? { allowedRoutes } : {}),
    };
}

function randomSuffix(): string {
    return randomBytes(3).toString("hex");
}

export class BotStore {
    private readonly mutations = new SerialChain();

    constructor(private readonly options: BotStoreOptions = {}) {}

    private home(): string {
        return this.options.home ?? tacoHome();
    }

    /** Effective `$TACO_HOME` directory used by this store. */
    rootHome(): string {
        return this.home();
    }

    /** Synchronous profile lookup for hot-path runtime thunks; returns undefined if absent/corrupt. */
    getProfileSync(botId: string): BotProfile | undefined {
        if (!isValidBotId(botId)) return undefined;
        const path = botConfigPath(botId, this.home());
        if (!existsSync(path)) return undefined;
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
            if (!isBotProfile(parsed) || parsed.id !== botId) {
                log.warn(`ignoring malformed bot profile at ${path}`);
                return undefined;
            }
            if (parsed.isMaster && !isMasterBot(parsed)) {
                const { isMaster: _ignored, ...sanitized } = parsed;
                return sanitized;
            }
            return parsed;
        } catch (err) {
            log.warn(`failed to read bot profile ${path}: ${String(err)}`);
            return undefined;
        }
    }

    /** Idempotently ensure the global singleton Master Bot exists on disk. */
    ensureMasterSync(): BotProfile {
        const existing = this.getProfileSync(MASTER_BOT_ID);
        if (existing) {
            // One-time smooth upgrade from the retired default "crown" icon; new UI/tools never emit "crown".
            const upgradeLegacyAvatar = existing.avatar === "crown";
            if (existing.isMaster && !existing.archived && !upgradeLegacyAvatar) return existing;
            const repaired: BotProfile = {
                ...existing,
                isMaster: true,
                archived: false,
                ...(upgradeLegacyAvatar ? { avatar: "morph:hexagon:amber" } : {}),
                updatedAt: Date.now(),
            };
            writeJsonAtomicSync(botConfigPath(MASTER_BOT_ID, this.home()), repaired, {
                indent: 2,
                trailingNewline: true,
            });
            return repaired;
        }
        const now = Date.now();
        const master: BotProfile = {
            id: MASTER_BOT_ID,
            name: "Master",
            handle: MASTER_BOT_ID,
            isMaster: true,
            avatar: "morph:hexagon:amber",
            description:
                "Global master coordinator with access to all workspaces, bots, and IM directories.",
            toolsPolicy: MASTER_DEFAULT_TOOLS_POLICY,
            inheritGlobalInstructions: true,
            inheritGlobalMemory: true,
            archived: false,
            createdAt: now,
            updatedAt: now,
        };
        mkdirSync(botWorkspaceSubdir(MASTER_BOT_ID, this.home()), { recursive: true });
        writeJsonAtomicSync(botConfigPath(MASTER_BOT_ID, this.home()), master, {
            indent: 2,
            trailingNewline: true,
        });
        if (!existsSync(botAgentsMdPath(MASTER_BOT_ID, this.home()))) {
            writeTextAtomicSync(
                botAgentsMdPath(MASTER_BOT_ID, this.home()),
                defaultMasterAgentsMd(),
            );
        }
        log.info(`initialized global master bot at ${botDir(MASTER_BOT_ID, this.home())}`);
        return master;
    }

    /** List bots on disk, with the Master Bot always pinned first, then sorted by creation time. */
    list(options: { includeArchived?: boolean } = {}): BotProfile[] {
        const root = botsRoot(this.home());
        if (!existsSync(root)) return [];
        const includeArchived = options.includeArchived === true;
        const profiles: BotProfile[] = [];
        for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !isValidBotId(entry.name)) continue;
            const profile = this.getProfileSync(entry.name);
            if (!profile) continue;
            if (!includeArchived && profile.archived) continue;
            profiles.push(profile);
        }
        profiles.sort((a, b) => {
            const aMaster = a.isMaster ? 0 : 1;
            const bMaster = b.isMaster ? 0 : 1;
            if (aMaster !== bMaster) return aMaster - bMaster;
            return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
        });
        return profiles;
    }

    /** Read one bot's profile and `AGENTS.md` body. */
    get(botId: string): BotsGetResult {
        const profile = this.getProfileSync(botId);
        if (!profile) throw new BotNotFoundError(botId);
        const agentsPath = botAgentsMdPath(botId, this.home());
        const agentsMd = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8") : "";
        return { bot: profile, agentsMd };
    }

    /** Create a new bot with unique id/handle, managed directory, `bot.json`, and `AGENTS.md`. */
    create(params: BotsCreateParams): Promise<BotsGetResult> {
        return this.mutations.run(async () => {
            const name = params.name.trim();
            if (name.length === 0) {
                throw new BotValidationError("bot name must not be empty");
            }
            const existing = this.list({ includeArchived: true });
            const activeHandles = new Set(
                existing.filter((b) => !b.archived).map((b) => b.handle.toLowerCase()),
            );
            // Reserve `@master` handle alongside the `master` id.
            activeHandles.add(MASTER_BOT_ID);
            const existingIds = new Set(existing.map((b) => b.id));
            // Reserve the singleton Master Bot id so a newly created bot before
            // `ensureMasterSync()` runs can never claim `master` and be absorbed.
            existingIds.add(MASTER_BOT_ID);

            const slug = deriveBotSlug(name);
            let handle: string;
            if (params.handle !== undefined) {
                const normalized = normalizeBotHandle(params.handle);
                if (!normalized) {
                    throw new BotValidationError(`invalid bot handle: "${params.handle}"`);
                }
                if (activeHandles.has(normalized)) {
                    throw new BotConflictError(`bot handle "@${normalized}" is already in use`);
                }
                handle = normalized;
            } else {
                handle = activeHandles.has(slug) ? `${slug}-${randomSuffix()}` : slug;
                while (activeHandles.has(handle)) {
                    handle = `${slug}-${randomSuffix()}`;
                }
            }

            let id = existingIds.has(slug) ? `${slug}-${randomSuffix()}` : slug;
            while (existingIds.has(id) || existsSync(botDir(id, this.home()))) {
                id = `${slug}-${randomSuffix()}`;
            }

            if (params.avatar !== undefined && !isValidBotAvatar(params.avatar)) {
                throw new BotValidationError("invalid bot avatar format");
            }
            const now = Date.now();
            const description = (params.description ?? "").trim();
            const unattendedPolicy: BotUnattendedPolicy =
                params.toolsPolicy?.unattendedPolicy ?? "read-only";
            const channelsPolicy = normalizeChannelsPolicy(params.toolsPolicy?.channels);
            const toolsPolicy: BotToolsPolicy = {
                fsTools: params.toolsPolicy?.fsTools ?? DEFAULT_BOT_TOOLS_POLICY.fsTools,
                shell: params.toolsPolicy?.shell ?? DEFAULT_BOT_TOOLS_POLICY.shell,
                subagents: params.toolsPolicy?.subagents ?? DEFAULT_BOT_TOOLS_POLICY.subagents,
                unattendedPolicy,
                ...(channelsPolicy ? { channels: channelsPolicy } : {}),
            };
            const profile: BotProfile = {
                id,
                name,
                handle,
                ...(params.avatar !== undefined && params.avatar.length > 0
                    ? { avatar: params.avatar }
                    : {}),
                description,
                ...(params.model ? { model: params.model } : {}),
                ...(params.thinkingLevel ? { thinkingLevel: params.thinkingLevel } : {}),
                toolsPolicy,
                inheritGlobalInstructions: params.inheritGlobalInstructions ?? false,
                inheritGlobalMemory: params.inheritGlobalMemory ?? false,
                archived: false,
                createdAt: now,
                updatedAt: now,
            };

            const agentsMd = params.agentsMd ?? defaultAgentsMd(name, description);
            const dir = botDir(id, this.home());
            mkdirSync(botWorkspaceSubdir(id, this.home()), { recursive: true });
            await writeJsonAtomic(botConfigPath(id, this.home()), profile, {
                indent: 2,
                trailingNewline: true,
            });
            await writeTextAtomic(botAgentsMdPath(id, this.home()), agentsMd);
            log.info(`created bot ${id} (@${handle}) at ${dir}`);
            return { bot: profile, agentsMd };
        });
    }

    /** Partially update `bot.json` and/or `AGENTS.md`. */
    update(params: BotsUpdateParams): Promise<BotsGetResult> {
        return this.mutations.run(async () => {
            const current = this.get(params.botId);
            const { bot } = current;
            const isMaster = isMasterBot(bot);
            if (isMaster && params.archived === true) {
                throw new BotValidationError("master bot cannot be archived");
            }
            const nextArchived = isMaster ? false : (params.archived ?? bot.archived);

            let nextName = bot.name;
            if (params.name !== undefined) {
                const trimmed = params.name.trim();
                if (trimmed.length === 0) {
                    throw new BotValidationError("bot name must not be empty");
                }
                nextName = trimmed;
            }

            let nextHandle = bot.handle;
            if (params.handle !== undefined) {
                const normalized = normalizeBotHandle(params.handle);
                if (!normalized) {
                    throw new BotValidationError(`invalid bot handle: "${params.handle}"`);
                }
                nextHandle = normalized;
            }

            if (!nextArchived) {
                const collision = this.list({ includeArchived: false }).find(
                    (other) =>
                        other.id !== bot.id &&
                        other.handle.toLowerCase() === nextHandle.toLowerCase(),
                );
                if (collision) {
                    throw new BotConflictError(`bot handle "@${nextHandle}" is already in use`);
                }
            }

            if (
                params.avatar !== undefined &&
                params.avatar !== null &&
                !isValidBotAvatar(params.avatar)
            ) {
                throw new BotValidationError("invalid bot avatar format");
            }
            const nextAvatar =
                params.avatar === null
                    ? undefined
                    : params.avatar !== undefined
                      ? params.avatar.length > 0
                          ? params.avatar
                          : undefined
                      : bot.avatar;
            const nextModel = params.model === null ? undefined : (params.model ?? bot.model);
            const nextThinking =
                params.thinkingLevel === null
                    ? undefined
                    : (params.thinkingLevel ?? bot.thinkingLevel);
            const nextDefaultDm =
                params.defaultDmSessionId === null
                    ? undefined
                    : (params.defaultDmSessionId ?? bot.defaultDmSessionId);
            const nextPeerDm =
                params.peerDmSessionId === null
                    ? undefined
                    : (params.peerDmSessionId ?? bot.peerDmSessionId);

            const updated: BotProfile = {
                id: bot.id,
                name: nextName,
                handle: nextHandle,
                ...(isMaster ? { isMaster: true } : {}),
                ...(nextAvatar !== undefined ? { avatar: nextAvatar } : {}),
                description:
                    params.description !== undefined ? params.description.trim() : bot.description,
                ...(nextModel !== undefined ? { model: nextModel } : {}),
                ...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
                toolsPolicy: {
                    fsTools: params.toolsPolicy?.fsTools ?? bot.toolsPolicy.fsTools,
                    shell: params.toolsPolicy?.shell ?? bot.toolsPolicy.shell,
                    subagents: params.toolsPolicy?.subagents ?? bot.toolsPolicy.subagents,
                    unattendedPolicy:
                        params.toolsPolicy?.unattendedPolicy ??
                        bot.toolsPolicy.unattendedPolicy ??
                        "read-only",
                    ...(params.toolsPolicy?.channels !== undefined
                        ? {
                              channels: normalizeChannelsPolicy(
                                  params.toolsPolicy.channels,
                                  bot.toolsPolicy.channels,
                              ),
                          }
                        : bot.toolsPolicy.channels !== undefined
                          ? { channels: bot.toolsPolicy.channels }
                          : {}),
                },
                inheritGlobalInstructions:
                    params.inheritGlobalInstructions ?? bot.inheritGlobalInstructions,
                inheritGlobalMemory: params.inheritGlobalMemory ?? bot.inheritGlobalMemory,
                ...(nextDefaultDm !== undefined ? { defaultDmSessionId: nextDefaultDm } : {}),
                ...(nextPeerDm !== undefined ? { peerDmSessionId: nextPeerDm } : {}),
                ...(bot.onboardedAt !== undefined ? { onboardedAt: bot.onboardedAt } : {}),
                archived: nextArchived,
                createdAt: bot.createdAt,
                updatedAt: Date.now(),
            };

            const nextAgentsMd = params.agentsMd ?? current.agentsMd;
            await writeJsonAtomic(botConfigPath(bot.id, this.home()), updated, {
                indent: 2,
                trailingNewline: true,
            });
            if (params.agentsMd !== undefined) {
                await writeTextAtomic(botAgentsMdPath(bot.id, this.home()), nextAgentsMd);
            }
            return { bot: updated, agentsMd: nextAgentsMd };
        });
    }

    /** Persist onboarding state (`defaultDmSessionId` / `onboardedAt`) without touching `AGENTS.md`. */
    setOnboardingState(
        botId: string,
        patch: {
            readonly defaultDmSessionId?: BotProfile["defaultDmSessionId"] | null;
            readonly onboardedAt?: number;
        },
    ): Promise<BotProfile> {
        return this.mutations.run(async () => {
            const { bot } = this.get(botId);
            const nextDefaultDm =
                patch.defaultDmSessionId === null
                    ? undefined
                    : (patch.defaultDmSessionId ?? bot.defaultDmSessionId);
            const nextOnboardedAt = patch.onboardedAt ?? bot.onboardedAt;
            const updated: BotProfile = {
                ...bot,
                updatedAt: Date.now(),
            };
            if (nextDefaultDm !== undefined) {
                (
                    updated as { defaultDmSessionId?: BotProfile["defaultDmSessionId"] }
                ).defaultDmSessionId = nextDefaultDm;
            } else {
                delete (updated as { defaultDmSessionId?: BotProfile["defaultDmSessionId"] })
                    .defaultDmSessionId;
            }
            if (nextOnboardedAt !== undefined) {
                (updated as { onboardedAt?: number }).onboardedAt = nextOnboardedAt;
            }
            await writeJsonAtomic(botConfigPath(bot.id, this.home()), updated, {
                indent: 2,
                trailingNewline: true,
            });
            return updated;
        });
    }

    /** Archive (default) or purge a bot and its managed storage partitions. */
    delete(params: BotsDeleteParams): Promise<BotsDeleteResult> {
        return this.mutations.run(async () => {
            const profile = this.getProfileSync(params.botId);
            if (!profile) throw new BotNotFoundError(params.botId);
            if (isMasterBot(profile)) {
                throw new BotValidationError("master bot cannot be deleted");
            }

            if (!params.purge) {
                const archived: BotProfile = {
                    ...profile,
                    archived: true,
                    updatedAt: Date.now(),
                };
                await writeJsonAtomic(botConfigPath(profile.id, this.home()), archived, {
                    indent: 2,
                    trailingNewline: true,
                });
                return { botId: profile.id, deleted: true, purged: false };
            }

            const dir = botDir(profile.id, this.home());
            const sessionsDir = botSessionsRoot(profile.id, this.home());
            const memDir = memoryProjectDir(makeBotCwd(profile.id), this.home());
            const cpDir = checkpointStoragePaths(
                botWorkspaceSubdir(profile.id, this.home()),
                this.home(),
            ).root;
            for (const target of [dir, sessionsDir, memDir, cpDir]) {
                rmSync(target, { recursive: true, force: true });
            }
            return { botId: profile.id, deleted: true, purged: true };
        });
    }
}
