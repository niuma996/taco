/**
 * File-backed store for bot groups under `$TACO_HOME/bot-groups/<groupId>/`.
 *
 * - `group.json`: group metadata (`BotGroupProfile`)
 * - `members.json`: per-member isolated Pi session id + last delivered msgId cursor
 * - `messages.jsonl`: append-only shared group timeline
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type {
    BotGroupMessage,
    BotGroupProfile,
    BotGroupsCreateParams,
    BotGroupsHistoryResult,
    BotGroupsUpdateParams,
    SessionId,
} from "@taco-ai/protocol";
import { ErrorCodes, isValidBotId } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { DomainError } from "../lib/domainError.ts";
import { createLogger } from "../lib/logger.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import {
    botGroupConfigPath,
    botGroupDir,
    botGroupMembersPath,
    botGroupMessagesPath,
    botGroupsRoot,
    botGroupWorkspaceSubdir,
    makeBotGroupSessionId,
} from "./botGroupPaths.ts";
import { deriveBotSlug } from "./botPaths.ts";

const log = createLogger("bots:groupStore");

const DEFAULT_GROUP_RELAY_LIMIT = 4;
const MAX_GROUP_RELAY_LIMIT = 10;
/** Cap on historical messages replayed when a member has no cursor or its cursor was pruned. */
const DEFAULT_CATCHUP_LIMIT = 20;

export class BotGroupNotFoundError extends DomainError {
    constructor(readonly groupId: string) {
        super(ErrorCodes.NotFound, `Bot group not found: ${groupId}`);
    }
}

export class BotGroupValidationError extends DomainError {
    constructor(message: string) {
        super(ErrorCodes.InvalidParams, message);
    }
}

export interface BotGroupMemberStateRecord {
    readonly sessionId: SessionId;
    readonly lastDeliveredMsgId?: string;
}

type MembersFile = Record<string, BotGroupMemberStateRecord>;

export interface BotGroupStoreOptions {
    readonly home?: string;
}

function clampRelayLimit(raw: number | undefined): number {
    if (raw === undefined) return DEFAULT_GROUP_RELAY_LIMIT;
    if (!Number.isInteger(raw) || raw < 0 || raw > MAX_GROUP_RELAY_LIMIT) {
        throw new BotGroupValidationError(
            `relayLimit must be an integer between 0 and ${MAX_GROUP_RELAY_LIMIT}`,
        );
    }
    return raw;
}

function dedupeIds(ids: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
        if (!isValidBotId(id)) {
            throw new BotGroupValidationError(`invalid member botId: "${id}"`);
        }
        if (!seen.has(id)) {
            seen.add(id);
            out.push(id);
        }
    }
    if (out.length === 0) {
        throw new BotGroupValidationError("group must have at least one member bot");
    }
    return out;
}

function isBotGroupProfile(value: unknown): value is BotGroupProfile {
    if (!value || typeof value !== "object") return false;
    const raw = value as Record<string, unknown>;
    return (
        typeof raw.id === "string" &&
        isValidBotId(raw.id) &&
        typeof raw.name === "string" &&
        raw.name.trim().length > 0 &&
        Array.isArray(raw.memberBotIds) &&
        typeof raw.relayLimit === "number"
    );
}

export class BotGroupStore {
    private readonly mutations = new SerialChain();

    constructor(private readonly options: BotGroupStoreOptions = {}) {}

    private home(): string {
        return this.options.home ?? tacoHome();
    }

    /** Effective `$TACO_HOME` directory used by this store. */
    rootHome(): string {
        return this.home();
    }

    getProfileSync(groupId: string): BotGroupProfile | undefined {
        if (!isValidBotId(groupId)) return undefined;
        const path = botGroupConfigPath(groupId, this.home());
        if (!existsSync(path)) return undefined;
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
            if (!isBotGroupProfile(parsed) || parsed.id !== groupId) return undefined;
            return parsed;
        } catch (err) {
            log.warn(`failed to read bot group ${path}: ${String(err)}`);
            return undefined;
        }
    }

    list(): BotGroupProfile[] {
        const root = botGroupsRoot(this.home());
        if (!existsSync(root)) return [];
        const groups: BotGroupProfile[] = [];
        for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !isValidBotId(entry.name)) continue;
            const group = this.getProfileSync(entry.name);
            if (group) groups.push(group);
        }
        groups.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        return groups;
    }

    listForBot(botId: string): BotGroupProfile[] {
        return this.list().filter((g) => g.memberBotIds.includes(botId));
    }

    /**
     * Shared workspace directories of every group the bot currently belongs
     * to, created on demand. Recomputed per call so joining a group grants
     * its workspace and leaving (or deleting) it revokes access without any
     * persisted per-bot grant to synchronize.
     */
    sharedWorkspaceRootsForBot(botId: string): string[] {
        const roots: string[] = [];
        for (const group of this.listForBot(botId)) {
            const dir = botGroupWorkspaceSubdir(group.id, this.home());
            try {
                mkdirSync(dir, { recursive: true });
                roots.push(dir);
            } catch {
                // A group whose directory cannot be created contributes no root.
            }
        }
        return roots;
    }

    get(groupId: string): BotGroupProfile {
        const group = this.getProfileSync(groupId);
        if (!group) throw new BotGroupNotFoundError(groupId);
        return group;
    }

    create(params: BotGroupsCreateParams): Promise<BotGroupProfile> {
        return this.mutations.run(async () => {
            const name = params.name.trim();
            if (name.length === 0) {
                throw new BotGroupValidationError("group name must not be empty");
            }
            const memberBotIds = dedupeIds(params.memberBotIds);
            const relayLimit = clampRelayLimit(params.relayLimit);
            const slug = deriveBotSlug(name);
            let id = slug;
            while (existsSync(botGroupDir(id, this.home()))) {
                id = `${slug}-${randomBytes(3).toString("hex")}`;
            }
            const now = Date.now();
            const profile: BotGroupProfile = {
                id,
                name,
                ...(params.avatar ? { avatar: params.avatar } : {}),
                description: (params.description ?? "").trim(),
                memberBotIds,
                relayLimit,
                ...(params.allowExternalWrites ? { allowExternalWrites: true } : {}),
                createdAt: now,
                updatedAt: now,
            };
            mkdirSync(botGroupDir(id, this.home()), { recursive: true });
            await writeJsonAtomic(botGroupConfigPath(id, this.home()), profile, {
                indent: 2,
                trailingNewline: true,
            });
            await writeJsonAtomic(botGroupMembersPath(id, this.home()), {}, { indent: 2 });
            return profile;
        });
    }

    update(params: BotGroupsUpdateParams): Promise<BotGroupProfile> {
        return this.mutations.run(async () => {
            const current = this.get(params.groupId);
            const nextName = params.name !== undefined ? params.name.trim() : current.name;
            if (nextName.length === 0) {
                throw new BotGroupValidationError("group name must not be empty");
            }
            const nextAvatar =
                params.avatar === null
                    ? undefined
                    : params.avatar !== undefined
                      ? params.avatar || undefined
                      : current.avatar;
            const nextAutoRelayPaused =
                params.autoRelayPaused !== undefined
                    ? params.autoRelayPaused || undefined
                    : current.autoRelayPaused;
            const nextAllowExternalWrites =
                params.allowExternalWrites !== undefined
                    ? params.allowExternalWrites || undefined
                    : current.allowExternalWrites;
            const updated: BotGroupProfile = {
                ...current,
                name: nextName,
                ...(nextAvatar !== undefined ? { avatar: nextAvatar } : {}),
                description:
                    params.description !== undefined
                        ? params.description.trim()
                        : current.description,
                memberBotIds:
                    params.memberBotIds !== undefined
                        ? dedupeIds(params.memberBotIds)
                        : current.memberBotIds,
                relayLimit:
                    params.relayLimit !== undefined
                        ? clampRelayLimit(params.relayLimit)
                        : current.relayLimit,
                ...(nextAutoRelayPaused ? { autoRelayPaused: true } : {}),
                ...(nextAllowExternalWrites ? { allowExternalWrites: true } : {}),
                updatedAt: Date.now(),
            };
            if (nextAvatar === undefined && "avatar" in updated) {
                delete (updated as { avatar?: string }).avatar;
            }
            if (!nextAutoRelayPaused && "autoRelayPaused" in updated) {
                delete (updated as { autoRelayPaused?: boolean }).autoRelayPaused;
            }
            if (!nextAllowExternalWrites && "allowExternalWrites" in updated) {
                delete (updated as { allowExternalWrites?: boolean }).allowExternalWrites;
            }
            await writeJsonAtomic(botGroupConfigPath(current.id, this.home()), updated, {
                indent: 2,
                trailingNewline: true,
            });
            if (params.memberBotIds !== undefined) {
                const kept = new Set(updated.memberBotIds);
                const members = this.readMembersFile(current.id);
                let changed = false;
                for (const id of Object.keys(members)) {
                    if (!kept.has(id)) {
                        delete members[id];
                        changed = true;
                    }
                }
                if (changed) {
                    await writeJsonAtomic(botGroupMembersPath(current.id, this.home()), members, {
                        indent: 2,
                        trailingNewline: true,
                    });
                }
            }
            return updated;
        });
    }

    /** Remove a deleted/archived bot from all groups and their `members.json` records. */
    removeBotFromAllGroups(botId: string): Promise<string[]> {
        return this.mutations.run(async () => {
            const affected: string[] = [];
            for (const group of this.list()) {
                if (!group.memberBotIds.includes(botId)) continue;
                const nextMembers = group.memberBotIds.filter((id) => id !== botId);
                const updated: BotGroupProfile = {
                    ...group,
                    memberBotIds: nextMembers,
                    updatedAt: Date.now(),
                };
                await writeJsonAtomic(botGroupConfigPath(group.id, this.home()), updated, {
                    indent: 2,
                    trailingNewline: true,
                });
                const memberStates = this.readMembersFile(group.id);
                if (botId in memberStates) {
                    delete memberStates[botId];
                    await writeJsonAtomic(
                        botGroupMembersPath(group.id, this.home()),
                        memberStates,
                        { indent: 2, trailingNewline: true },
                    );
                }
                affected.push(group.id);
            }
            return affected;
        });
    }

    delete(groupId: string): Promise<{ groupId: string; deleted: boolean }> {
        return this.mutations.run(async () => {
            this.get(groupId);
            rmSync(botGroupDir(groupId, this.home()), { recursive: true, force: true });
            return { groupId, deleted: true };
        });
    }

    /** Append a message to the group's shared JSONL timeline. */
    appendMessage(
        message: Omit<BotGroupMessage, "msgId" | "createdAt"> & {
            msgId?: string;
            createdAt?: number;
        },
    ): Promise<BotGroupMessage> {
        return this.mutations.run(async () => {
            this.get(message.groupId);
            const full: BotGroupMessage = {
                ...message,
                msgId: message.msgId ?? uuidv7(),
                createdAt: message.createdAt ?? Date.now(),
            };
            const path = botGroupMessagesPath(message.groupId, this.home());
            mkdirSync(botGroupDir(message.groupId, this.home()), { recursive: true });
            appendFileSync(path, `${JSON.stringify(full)}\n`, "utf8");
            return full;
        });
    }

    private readAllMessages(groupId: string): BotGroupMessage[] {
        this.get(groupId);
        const path = botGroupMessagesPath(groupId, this.home());
        if (!existsSync(path)) return [];
        const lines = readFileSync(path, "utf8").split(/\r?\n/);
        const messages: BotGroupMessage[] = [];
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                messages.push(JSON.parse(trimmed) as BotGroupMessage);
            } catch (err) {
                log.warn(`skipping malformed group message line in ${path}: ${String(err)}`);
            }
        }
        return messages;
    }

    /** Paginated history read (newest page by default, or messages strictly before `beforeMsgId`). */
    readHistory(
        groupId: string,
        options: { beforeMsgId?: string; limit?: number } = {},
    ): BotGroupsHistoryResult {
        const all = this.readAllMessages(groupId);
        const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
        let end = all.length;
        if (options.beforeMsgId) {
            const idx = all.findIndex((m) => m.msgId === options.beforeMsgId);
            end = idx === -1 ? 0 : idx;
        }
        const start = Math.max(0, end - limit);
        return {
            groupId,
            messages: all.slice(start, end),
            hasMore: start > 0,
        };
    }

    /**
     * Slice messages strictly after `afterMsgId` and report how many earlier
     * messages were dropped when falling back to `DEFAULT_CATCHUP_LIMIT`.
     */
    sliceMessagesAfterWithMeta(
        groupId: string,
        afterMsgId?: string,
    ): { readonly messages: BotGroupMessage[]; readonly omittedCount: number } {
        const all = this.readAllMessages(groupId);
        if (!afterMsgId) {
            const messages = all.slice(-DEFAULT_CATCHUP_LIMIT);
            return { messages, omittedCount: Math.max(0, all.length - messages.length) };
        }
        const idx = all.findIndex((m) => m.msgId === afterMsgId);
        if (idx === -1) {
            const messages = all.slice(-DEFAULT_CATCHUP_LIMIT);
            return { messages, omittedCount: Math.max(0, all.length - messages.length) };
        }
        return { messages: all.slice(idx + 1), omittedCount: 0 };
    }

    /**
     * Slice messages strictly after `afterMsgId`. When `afterMsgId` is absent or no longer
     * present in `messages.jsonl`, caps replay to the most recent `DEFAULT_CATCHUP_LIMIT`
     * messages so newly added or reset members never flood their context with full history.
     */
    sliceMessagesAfter(groupId: string, afterMsgId?: string): BotGroupMessage[] {
        return this.sliceMessagesAfterWithMeta(groupId, afterMsgId).messages;
    }

    private readMembersFile(groupId: string): MembersFile {
        const path = botGroupMembersPath(groupId, this.home());
        if (!existsSync(path)) return {};
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
            return parsed && typeof parsed === "object" ? (parsed as MembersFile) : {};
        } catch {
            return {};
        }
    }

    /** Read all persisted per-member session states for a group. */
    readMembersState(groupId: string): Readonly<Record<string, BotGroupMemberStateRecord>> {
        return this.readMembersFile(groupId);
    }

    /** Ensure a member bot has a stable isolated Pi session id for this group. */
    ensureMemberState(groupId: string, botId: string): Promise<BotGroupMemberStateRecord> {
        return this.mutations.run(async () => {
            this.get(groupId);
            const members = this.readMembersFile(groupId);
            const existing = members[botId];
            if (existing?.sessionId) return existing;
            const created: BotGroupMemberStateRecord = {
                sessionId: makeBotGroupSessionId(),
            };
            members[botId] = created;
            await writeJsonAtomic(botGroupMembersPath(groupId, this.home()), members, {
                indent: 2,
                trailingNewline: true,
            });
            return created;
        });
    }

    /** Advance a member's delivered message cursor after its turn receives the delta. */
    advanceMemberCursor(groupId: string, botId: string, lastDeliveredMsgId: string): Promise<void> {
        return this.mutations.run(async () => {
            this.get(groupId);
            const members = this.readMembersFile(groupId);
            const existing = members[botId] ?? { sessionId: makeBotGroupSessionId() };
            members[botId] = { ...existing, lastDeliveredMsgId };
            await writeJsonAtomic(botGroupMembersPath(groupId, this.home()), members, {
                indent: 2,
                trailingNewline: true,
            });
        });
    }
}
