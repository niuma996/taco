import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImChatType, ImConversationEntry } from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    createRpcRequest,
    deriveImChatType,
    makeImCwd,
    parseImCwd,
    RPC,
} from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import type { ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import { readWithBackupFallback, writeTextAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";

const log = createLogger("channel:router");

interface RouteEntry {
    sessionId: string;
    lastUsedAt: number;
    chatType?: ImChatType;
}

/** routing.json is the source of truth for IM routing — peerId and chatId
 *  are not persisted anywhere else. If routing.json is missing/corrupt the
 *  routes are lost; the next inbound message will create a fresh session for
 *  that peer. */
export class ConversationRouter extends EventEmitter {
    private readonly routes = new Map<string, RouteEntry>(); // key = imCwd
    private readonly inflight = new Map<
        string,
        {
            promise: Promise<{ workspace: string; sessionId: string }>;
            activity: { record: boolean };
        }
    >();
    private readonly persistPath: string;
    /** Debounce timer for the reuse path — a chatty peer would otherwise
     *  rewrite routing.json on every inbound message. */
    private persistTimer: ReturnType<typeof setTimeout> | undefined;
    /** Serializes persist() so a debounced write and a direct write cannot
     *  interleave their read-modify-write cycle. See persist(). */
    private readonly writes = new SerialChain();
    /** Warn once per workspace when rejecting a sticky group -> single downgrade. */
    private readonly warnedDowngrades = new Set<string>();

    private constructor(tacoHome: string) {
        super();
        this.persistPath = path.join(tacoHome, "sessions", "im", "routing.json");
    }

    /** Loads routing.json on startup. Does not receive a ServerRpcSurface —
     *  load only reads files; the surface is passed to route() /
     *  sessionExists() at call time. */
    static async load(tacoHome: string): Promise<ConversationRouter> {
        const router = new ConversationRouter(tacoHome);
        let fileRead = false;
        const loaded = await readWithBackupFallback(
            router.persistPath,
            (raw) => {
                const parsed: unknown = JSON.parse(raw);
                if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new Error("routing.json root must be an object");
                }
                return parsed as Record<string, RouteEntry>;
            },
            {
                maxBackups: 3,
                onPrimaryError: (e) => {
                    // Absent file is handled silently inside readWithBackupFallback;
                    // corrupt content is worth surfacing.
                    log.warn(`routing.json unreadable: ${e}`);
                },
            },
        );
        if (loaded) {
            if (loaded.recoveredFrom) {
                log.warn(
                    `routing.json unreadable; recovered routes from backup ${loaded.recoveredFrom}`,
                );
            }
            for (const [k, v] of Object.entries(loaded.value)) {
                if (!v || typeof v.sessionId !== "string") continue;
                // Drop keys that cannot round-trip (e.g. an empty peerId/chatId
                // written by an earlier bug): keeping them means route() hits a
                // cached key whose peer can never be resolved, so replies are
                // silently dropped forever. Skipping lets the next inbound
                // message recreate the route correctly.
                if (!parseImCwd(k)) {
                    log.warn(`unparseable routing key dropped, will be recreated: ${k}`);
                    continue;
                }
                router.routes.set(k, v);
            }
            fileRead = true;
            if (loaded.recoveredFrom && router.routes.size > 0) {
                try {
                    await fs.promises.mkdir(path.dirname(router.persistPath), { recursive: true });
                    // Overwrite without rotating so the corrupt primary cannot
                    // evict a valid backup into `.bak.1` on the next persist.
                    await writeTextAtomic(
                        router.persistPath,
                        JSON.stringify(Object.fromEntries(router.routes), null, 2),
                        { secure: true, backupCount: 0 },
                    );
                } catch (err) {
                    log.warn(`failed to repair routing.json after backup recovery: ${err}`);
                }
            }
        }
        if (fileRead && router.routes.size === 0) {
            // The file parsed but yielded nothing usable, which means every key
            // was dropped above. Nothing else persists peerId/chatId, so those
            // conversations are unreachable until their peer messages in again.
            log.warn("routing.json carried no usable routes — peers will re-route on next message");
        }
        return router;
    }

    /** Reverse lookup for outbound replies: a push frame carries only a
     *  sessionId, but a channel must address the platform peer. */
    findRouteBySessionId(
        sessionId: string,
    ): { channelId: string; peerId: string; chatId: string } | undefined {
        for (const [workspace, entry] of this.routes) {
            if (entry.sessionId === sessionId) return parseImCwd(workspace);
        }
        return undefined;
    }

    /**
     * Scoped lookup for callers that already know the workspace: only that
     * workspace's route may answer, and the session must still match. A bare
     * reverse scan could hand back a route another conversation recreated
     * under the same session id.
     */
    findRouteByWorkspace(
        workspace: string,
        sessionId: string,
    ): { channelId: string; peerId: string; chatId: string } | undefined {
        const entry = this.routes.get(workspace);
        if (entry?.sessionId !== sessionId) return undefined;
        return parseImCwd(workspace);
    }

    lookup(
        channelId: string,
        peerId: string,
        chatId: string,
    ):
        | {
              workspace: string;
              sessionId: string;
          }
        | undefined {
        const workspace = makeImCwd(channelId, peerId, chatId);
        const entry = this.routes.get(workspace);
        return entry ? { workspace, sessionId: entry.sessionId } : undefined;
    }

    lookupByWorkspace(workspace: string): { sessionId: string } | undefined {
        const entry = this.routes.get(workspace);
        return entry ? { sessionId: entry.sessionId } : undefined;
    }

    /** Persisted chatType (`"single" | "group"`) for a routed IM workspace, if recorded. */
    lookupChatType(workspace: string): ImChatType | undefined {
        return this.routes.get(workspace)?.chatType;
    }

    /**
     * Read-only enumeration of every IM conversation currently routed.
     * Sorted by `lastUsedAt` descending so the most recent chats surface
     * first — same ordering principle as SessionList. `channelId` filter
     * is applied before sorting, so the result is a stable per-channel
     * ordering, not a "first N across all channels" pick.
     */
    listAll(channelId?: string): ImConversationEntry[] {
        const entries: ImConversationEntry[] = [];
        for (const [workspace, entry] of this.routes) {
            const parsed = parseImCwd(workspace);
            if (!parsed) continue; // unparseable keys cannot be surfaced to the UI
            if (channelId && parsed.channelId !== channelId) continue;
            entries.push({
                channelId: parsed.channelId,
                peerId: parsed.peerId,
                chatId: parsed.chatId,
                sessionId: entry.sessionId,
                chatType: entry.chatType ?? deriveImChatType(parsed),
                lastUsedAt: entry.lastUsedAt,
            });
        }
        entries.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
        return entries;
    }

    /** Remove a route only if it still points at the expected session. */
    async remove(workspace: string, expectedSessionId?: string): Promise<boolean> {
        const existing = this.routes.get(workspace);
        if (!existing || (expectedSessionId && existing.sessionId !== expectedSessionId))
            return false;
        const removed = this.routes.delete(workspace);
        if (removed) {
            this.warnedDowngrades.delete(workspace);
            try {
                await this.persist();
            } catch (error) {
                if (!this.routes.has(workspace)) this.routes.set(workspace, existing);
                throw error;
            }
            // Deletions and stale-route pruning need the same refresh push as
            // new routes; listeners only need to re-read listConversations.
            this.emit("conversation");
        }
        return removed;
    }

    async route(
        hook: ServerRpcSurface,
        channelId: string,
        peerId: string,
        chatId: string,
        sessionId?: string,
        options: { recordActivity?: boolean; chatType?: ImChatType } = {},
    ): Promise<{ workspace: string; sessionId: string }> {
        const key = makeImCwd(channelId, peerId, chatId);
        if (hook.withWorkspaceAdmission) {
            return hook.withWorkspaceAdmission(key, () =>
                this.routeAdmitted(
                    hook,
                    key,
                    channelId,
                    peerId,
                    chatId,
                    sessionId,
                    options.recordActivity !== false,
                    options.chatType,
                ),
            );
        }
        return this.routeAdmitted(
            hook,
            key,
            channelId,
            peerId,
            chatId,
            sessionId,
            options.recordActivity !== false,
            options.chatType,
        );
    }

    private async routeAdmitted(
        hook: ServerRpcSurface,
        key: string,
        channelId: string,
        peerId: string,
        chatId: string,
        sessionId: string | undefined,
        recordActivity: boolean,
        chatType?: ImChatType,
    ): Promise<{ workspace: string; sessionId: string }> {
        hook.assertWorkspaceAvailable?.(key);
        // Serialize concurrent routes for the same workspace so two identical
        // triples cannot both miss and create duplicate sessions.
        const inflight = this.inflight.get(key);
        if (inflight) {
            inflight.activity.record ||= recordActivity;
            return inflight.promise;
        }
        const activity = { record: recordActivity };
        const pending = this.routeOnce(
            hook,
            key,
            channelId,
            peerId,
            chatId,
            sessionId,
            () => activity.record,
            chatType,
        );
        this.inflight.set(key, { promise: pending, activity });
        try {
            return await pending;
        } finally {
            this.inflight.delete(key);
        }
    }

    private async routeOnce(
        hook: ServerRpcSurface,
        key: string,
        channelId: string,
        peerId: string,
        chatId: string,
        sessionId: string | undefined,
        recordActivity: () => boolean,
        chatType?: ImChatType,
    ): Promise<{ workspace: string; sessionId: string }> {
        const workspace = key;
        const existing = this.routes.get(workspace);
        // JsonlSessionRepo.create does not throw on duplicate ids and does not
        // overwrite — it produces two parallel files. We MUST check sessionExists
        // via session.history (not session.list, which filters subagents) before
        // creating to avoid duplicates.
        if (existing && (await this.sessionExists(hook, workspace, existing.sessionId))) {
            let chatTypeChanged = false;
            if (chatType !== undefined && existing.chatType !== chatType) {
                if (existing.chatType === "group" && chatType === "single") {
                    // `group` is intentionally sticky (fail-closed); log once per route.
                    if (!this.warnedDowngrades.has(workspace)) {
                        this.warnedDowngrades.add(workspace);
                        log.warn(
                            `ignoring chatType downgrade from group to single for ${workspace}; keeping group`,
                        );
                    }
                } else {
                    existing.chatType = chatType;
                    chatTypeChanged = true;
                }
            }
            if (!recordActivity() && !chatTypeChanged)
                return { workspace, sessionId: existing.sessionId };
            if (recordActivity()) {
                existing.lastUsedAt = Math.max(Date.now(), existing.lastUsedAt + 1);
            }
            this.emit("activity");
            // Debounced, not immediate: the reuse path is hit on every inbound
            // message, and rewriting routing.json per message is disk churn.
            // 2s coalescing keeps the timestamp close enough to live for the
            // conversation list while not hammering the disk.
            if (!this.persistTimer) {
                this.persistTimer = setTimeout(() => {
                    this.persistTimer = undefined;
                    void this.persist().catch((e) => {
                        log.warn(`routing.json persist (debounced) failed: ${e}`);
                    });
                }, 2000);
                this.persistTimer.unref?.();
            }
            // sessionId arg is ignored on reuse — the existing route entry's id is
            // the authoritative session identity for this peer+chat conversation.
            return { workspace, sessionId: existing.sessionId };
        }

        // Use the caller-supplied id when given so the conversation uses a stable UUID
        // rather than leaking a platform message id into the session identity.
        const sid = sessionId ?? uuidv7();
        const created = await hook.dispatchRpc?.(
            createRpcRequest(randomUUID(), RPC.sessionCreate, {
                workspace: asWorkspaceId(workspace),
                sessionId: asSessionId(sid),
                imRouting: { channelId, peerId, chatId },
            }),
        );

        if (!created?.ok)
            throw new Error(
                created && !created.ok
                    ? (created.error?.message ?? "创建路由会话失败。")
                    : "创建路由会话失败。",
            );
        hook.assertWorkspaceAvailable?.(key);
        // One timestamp for both the route entry and the event: sampling
        // Date.now() twice let the pushed payload disagree with what listAll()
        // would report for the same conversation.
        const lastUsedAt = Date.now();
        const resolvedChatType = chatType ?? deriveImChatType({ peerId, chatId });
        this.routes.set(workspace, { sessionId: sid, lastUsedAt, chatType: resolvedChatType });
        await this.persist();
        // Inbound activity refreshes the list so hidden conversations can return.
        this.emit("conversation", {
            channelId,
            peerId,
            chatId,
            sessionId: sid,
            lastUsedAt,
        });
        return { workspace, sessionId: sid };
    }

    /** Uses session.history (not session.list, which filters subagents).
     *  Any failure is treated as "session does not exist" — triggers the create path. */
    private async sessionExists(
        hook: ServerRpcSurface,
        workspace: string,
        sessionId: string,
    ): Promise<boolean> {
        try {
            const res = await hook.dispatchRpc?.(
                createRpcRequest(randomUUID(), RPC.sessionHistory, {
                    workspace: asWorkspaceId(workspace),
                    sessionId: asSessionId(sessionId),
                }),
            );
            return res?.ok === true;
        } catch (e) {
            // Falling back to "does not exist" creates a fresh session, so the
            // peer silently loses continuity — worth surfacing.
            log.child({ sid: sessionId }).warn(`session.history failed, treating as absent: ${e}`);
            return false;
        }
    }

    /** Drain any debounced or in-flight `routing.json` write before shutdown. */
    async flush(): Promise<void> {
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = undefined;
            await this.persist();
            return;
        }
        await this.writes.run(async () => {});
    }

    /**
     * Serialized through a promise chain (same pattern as
     * FileChannelConfigStore): the debounced reuse-path timer and the
     * new-session path are independent callers, and each rewrites the whole
     * route table from `this.routes`.
     */
    private persist(): Promise<void> {
        return this.writes.run(async () => {
            const data = Object.fromEntries(this.routes);
            await fs.promises.mkdir(path.dirname(this.persistPath), { recursive: true });
            await writeTextAtomic(this.persistPath, JSON.stringify(data, null, 2), {
                secure: true,
                backupCount: 3,
            });
        });
    }
}
