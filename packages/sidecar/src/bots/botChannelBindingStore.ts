/**
 * Multi-process safe (uncached read, serialized atomic write) store for
 * IM channel ↔ Bot / BotGroup inbound routing bindings (`$TACO_HOME/bot-channel-bindings.json`).
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    type BotChannelBinding,
    type BotChannelBindingTarget,
    type BotChannelsDeleteBindingParams,
    type BotChannelsDeleteBindingResult,
    type BotChannelsListBindingsParams,
    type BotChannelsListBindingsResult,
    type BotChannelsSetBindingParams,
    type BotChannelsSetBindingResult,
    isValidBotId,
} from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { createLogger } from "../lib/logger.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import { BotValidationError } from "./botStore.ts";

const log = createLogger("bots:channelBindings");

const STORE_VERSION = 1;

interface StoredBindingsDocument {
    readonly version: typeof STORE_VERSION;
    readonly bindings: readonly BotChannelBinding[];
}

function botChannelBindingsPath(home: string = tacoHome()): string {
    return join(home, "bot-channel-bindings.json");
}

function isValidTarget(raw: unknown): raw is BotChannelBindingTarget {
    if (!raw || typeof raw !== "object") return false;
    const t = raw as Record<string, unknown>;
    if (t.kind === "bot") return typeof t.botId === "string" && isValidBotId(t.botId);
    if (t.kind === "group") return typeof t.groupId === "string" && isValidBotId(t.groupId);
    return false;
}

function isValidBinding(raw: unknown): raw is BotChannelBinding {
    if (!raw || typeof raw !== "object") return false;
    const b = raw as Record<string, unknown>;
    return (
        typeof b.id === "string" &&
        b.id.length > 0 &&
        typeof b.channelId === "string" &&
        b.channelId.length > 0 &&
        (b.chatId === undefined || (typeof b.chatId === "string" && b.chatId.length > 0)) &&
        isValidTarget(b.target) &&
        typeof b.enabled === "boolean" &&
        (b.allowedPeerIds === undefined ||
            (Array.isArray(b.allowedPeerIds) &&
                b.allowedPeerIds.every((p) => typeof p === "string" && p.trim().length > 0))) &&
        (b.allowGroupChats === undefined || typeof b.allowGroupChats === "boolean") &&
        typeof b.createdAt === "number" &&
        typeof b.updatedAt === "number"
    );
}

export interface BotChannelsControl {
    listBindings(params?: BotChannelsListBindingsParams): BotChannelsListBindingsResult;
    setBinding(params: BotChannelsSetBindingParams): Promise<BotChannelsSetBindingResult>;
    deleteBinding(params: BotChannelsDeleteBindingParams): Promise<BotChannelsDeleteBindingResult>;
}

/** Multi-process safe (uncached read, serialized atomic write) store for channel ↔ bot bindings. */
export class BotChannelBindingStore {
    private readonly writes = new SerialChain();

    constructor(private readonly home?: string) {}

    private filePath(): string {
        return botChannelBindingsPath(this.home ?? tacoHome());
    }

    list(channelId?: string): BotChannelBinding[] {
        const all = this.readAll();
        return channelId ? all.filter((b) => b.channelId === channelId) : all;
    }

    /**
     * Exact `(channelId, chatId)` binding takes priority over channel-wide default `(channelId, undefined)`.
     * Enforces optional `allowedPeerIds` and blocks channel-wide fallback on external group chats
     * unless `allowGroupChats: true` is explicitly configured.
     */
    resolve(
        channelId: string,
        chatId: string,
        options?: { readonly peerId?: string; readonly chatType?: "single" | "direct" | "group" },
    ): BotChannelBinding | undefined {
        const enabled = this.readAll().filter((b) => b.enabled && b.channelId === channelId);
        const matched =
            enabled.find((b) => b.chatId === chatId) ?? enabled.find((b) => b.chatId === undefined);
        if (!matched) return undefined;
        // Channel-wide (no chatId) bindings do not automatically match external group chats unless opted in.
        if (
            matched.chatId === undefined &&
            options?.chatType === "group" &&
            matched.allowGroupChats !== true
        ) {
            return undefined;
        }
        if (matched.allowedPeerIds !== undefined) {
            if (!options?.peerId || !matched.allowedPeerIds.includes(options.peerId)) {
                return undefined;
            }
        }
        return matched;
    }

    /** Upsert by `(channelId, chatId ?? "")` key so each scope has at most one binding. */
    async set(params: BotChannelsSetBindingParams): Promise<BotChannelBinding> {
        const channelId = params.channelId.trim();
        const chatId = params.chatId?.trim() || undefined;
        if (!channelId) throw new BotValidationError("channelId is required");
        if (!isValidTarget(params.target)) {
            throw new BotValidationError("invalid binding target");
        }
        return this.writes.run(async () => {
            const current = this.readAll();
            const now = Date.now();
            const existingIdx = current.findIndex(
                (b) => b.channelId === channelId && (b.chatId ?? "") === (chatId ?? ""),
            );
            const existing = existingIdx >= 0 ? current[existingIdx] : undefined;
            // Omitting `allowedPeerIds` preserves the existing allowlist; passing an
            // explicit empty array `[]` clears the allowlist (UI "leave blank to allow
            // any sender") by omitting the field from the stored binding.
            const allowedPeerIds =
                params.allowedPeerIds !== undefined
                    ? [...new Set(params.allowedPeerIds.map((p) => p.trim()).filter(Boolean))]
                    : existing?.allowedPeerIds;
            const allowGroupChats =
                params.allowGroupChats !== undefined
                    ? params.allowGroupChats
                    : existing?.allowGroupChats;
            const next: BotChannelBinding = {
                id: existing?.id ?? `bcb-${randomUUID().slice(0, 12)}`,
                channelId,
                ...(chatId ? { chatId } : {}),
                target: params.target,
                enabled: params.enabled ?? true,
                ...(allowedPeerIds && allowedPeerIds.length > 0 ? { allowedPeerIds } : {}),
                ...(allowGroupChats !== undefined ? { allowGroupChats } : {}),
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
            };
            const updated = [...current];
            if (existingIdx >= 0) updated[existingIdx] = next;
            else updated.push(next);
            await this.writeAll(updated);
            return next;
        });
    }

    async delete(bindingId: string): Promise<boolean> {
        return this.writes.run(async () => {
            const current = this.readAll();
            const next = current.filter((b) => b.id !== bindingId);
            if (next.length === current.length) return false;
            await this.writeAll(next);
            return true;
        });
    }

    async pruneBot(botId: string): Promise<string[]> {
        return this.writes.run(async () => {
            const current = this.readAll();
            const removed = current
                .filter((b) => b.target.kind === "bot" && b.target.botId === botId)
                .map((b) => b.id);
            if (removed.length === 0) return [];
            const removedSet = new Set(removed);
            await this.writeAll(current.filter((b) => !removedSet.has(b.id)));
            return removed;
        });
    }

    async pruneGroup(groupId: string): Promise<string[]> {
        return this.writes.run(async () => {
            const current = this.readAll();
            const removed = current
                .filter((b) => b.target.kind === "group" && b.target.groupId === groupId)
                .map((b) => b.id);
            if (removed.length === 0) return [];
            const removedSet = new Set(removed);
            await this.writeAll(current.filter((b) => !removedSet.has(b.id)));
            return removed;
        });
    }

    private readAll(): BotChannelBinding[] {
        const path = this.filePath();
        if (!existsSync(path)) return [];
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8")) as { bindings?: unknown };
            if (!Array.isArray(parsed.bindings)) return [];
            return parsed.bindings.filter(isValidBinding);
        } catch (err) {
            log.warn(`bot-channel-bindings.json unreadable, ignoring: ${String(err)}`);
            return [];
        }
    }

    private async writeAll(bindings: readonly BotChannelBinding[]): Promise<void> {
        const doc: StoredBindingsDocument = { version: STORE_VERSION, bindings };
        // Backups are retained for manual recovery only; readAll() stays fail-closed
        // so corrupt files never resurrect deleted or disabled bindings.
        await writeJsonAtomic(this.filePath(), doc, {
            indent: 2,
            trailingNewline: true,
            secure: true,
            backupCount: 3,
        });
    }
}
