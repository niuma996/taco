/**
 * session.* lifecycle handlers — create, attach, detach, delete, rename, list.
 *
 * Session file ownership and rollback are delegated to the workspace registry.
 */

import { readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
    AgentMessage,
    CreateSessionResult,
    EphemeralMcpState,
    ForkSessionResult,
    McpServerConfig,
    SessionAttachResult,
    SessionDeleteResult,
    SessionDetachResult,
    SessionId,
    SessionListCursor,
    SessionListEntry,
    SessionRenameResult,
    SubagentStartedPayload,
} from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    ErrorCodes,
    SESSION_LIST_DEFAULT_LIMIT,
    SESSION_LIST_MAX_LIMIT,
} from "@taco-ai/protocol";
import { composeForSession } from "../../attachments/composePrompt.ts";
import { validateMcpServers } from "../../config/config.ts";
import { createLogger } from "../../lib/logger.ts";
import type { JsonlSessionMetadata } from "../../runtime/pi/types.ts";
import { uuidv7 } from "../../runtime/pi/values.ts";
import { isHiddenSubagentSession, type SessionFacts } from "../../runtime/session/sessionFacts.ts";
import type { WorkspaceRuntime } from "../../runtime/workspace.ts";
import { promptTitle } from "../../tags/policy/visibility.ts";
import { withWorktreeTurn } from "../../worktree/worktreeContext.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";

const log = createLogger("session:lifecycle");

export function registerSessionLifecycleHandlers(): void {
    registerMethod("sessionList", true, async ({ workspace, cwd, params }) => {
        const list = await workspace.listSessions();
        // Subagent sessions are hidden from the main list. Kind lives in
        // taco facts (pi 0.85 removed the free-form metadata bag), so it
        // is read per session. Header parentSessionId is a second signal:
        // repo.create stamps it atomically, covering the window before
        // writeSessionFacts. A facts-read failure still yields {} so a
        // pre-0.85 user session stays visible — but a header parent still
        // hides the row.
        const entries = await Promise.all(
            list.map(async (m) => ({
                meta: m,
                facts: await workspace.getSessionFacts(m.id as SessionId).catch((err) => {
                    log.error(
                        "getSessionFacts failed in session.list; treating as unfacted",
                        m.id,
                        err,
                    );
                    return {} as Awaited<ReturnType<typeof workspace.getSessionFacts>>;
                }),
            })),
        );
        const all = await Promise.all(
            entries
                .filter(({ facts, meta }) => !isHiddenSubagentSession(facts, meta.parentSessionId))
                .map(({ facts, meta }) => buildSessionEntry(workspace, meta, facts)),
        );
        // Sort by updatedAt desc with createdAt fallback, id desc tiebreaker.
        const sorted = sortSessionsDesc(all);
        // The query filter runs before pagination, so the cursor and the
        // total both describe the filtered set — "load more" pages through
        // the matches, not through the workspace's whole list.
        const matched = filterSessionsByQuery(sorted, params.query);
        const limit = normalizeLimit(params.limit);
        if (params.full) {
            return {
                workspace: cwd,
                sessions: matched,
                total: matched.length,
            };
        }
        const startIdx = findCursorIndex(matched, params.cursor);
        const pageEnd = startIdx + limit;
        const page = matched.slice(startIdx, pageEnd);
        const last = page[page.length - 1];
        const nextCursor: SessionListCursor | undefined =
            pageEnd < matched.length && last
                ? { updatedAt: last.updatedAt ?? last.createdAt, id: last.id }
                : undefined;
        return {
            workspace: cwd,
            sessions: page,
            nextCursor,
            // Always the true count of what was listed (already computed
            // in-memory above), not just this page's size — the sidebar shows
            // "N sessions" for the whole workspace, not the loaded count.
            total: matched.length,
        };
    });

    registerMethod(
        "sessionCreate",
        true,
        async ({ workspace, params, connectionId }) => {
            if (!workspace.defaultModel) {
                throw new RpcHandlerError(
                    ErrorCodes.InvalidState,
                    "no model configured — select a provider and model in Settings",
                );
            }
            const sessionId = params.sessionId ?? uuidv7();
            const ephemeralMcpServers = validateEphemeralMcpServers(params.ephemeralMcpServers);
            // `imRouting` used to be stashed in the session's metadata bag, which
            // pi 0.85 removed. Nothing ever read it back — IM routing is derived
            // from the workspace (`workspace.imRouting`) on every use — so it is
            // simply not persisted any more.
            const meta = await workspace.createSession(asSessionId(sessionId));

            let assistantMessage: AgentMessage | null = null;
            const hasInitialPrompt =
                params.initialPrompt !== undefined && params.initialPrompt !== "";
            const hasInitialImages =
                params.initialImages !== undefined && params.initialImages.length > 0;
            const hasInitialAttachments =
                params.initialAttachments !== undefined && params.initialAttachments.length > 0;
            const hasEphemeral =
                ephemeralMcpServers !== undefined && ephemeralMcpServers.length > 0;
            // A session with session-scoped MCP servers attaches eagerly even
            // without a first prompt: the harness that owns those transports
            // exists only while attached, and the ACP bridge prompts directly
            // afterwards.
            // Sampled before the attach: it is the only way to tell this call's
            // mount from an overlay that was already live.
            const wasAttached = workspace.getAttached(asSessionId(meta.id)) !== undefined;
            if (hasInitialPrompt || hasInitialImages || hasInitialAttachments || hasEphemeral) {
                try {
                    const attached = await workspace.attach(asSessionId(meta.id), {
                        thinkingLevel: params.thinkingLevel,
                        ...(hasEphemeral ? { ephemeralMcpServers } : {}),
                        connectionId,
                    });
                    if (hasInitialPrompt || hasInitialImages || hasInitialAttachments) {
                        const title = promptTitle(params.initialPrompt ?? "");
                        if (title) {
                            try {
                                await workspace.setPlaceholderTitle(asSessionId(meta.id), title);
                            } catch (e) {
                                log.error("setPlaceholderTitle failed:", e);
                            }
                        }
                        const turn = await composeForSession(
                            workspace,
                            attached,
                            meta.id,
                            params.initialPrompt ?? "",
                            params.initialImages,
                            params.initialAttachments,
                        );
                        assistantMessage = await withWorktreeTurn(
                            {
                                sourceSessionId: asSessionId(meta.id),
                                text: params.initialPrompt ?? "",
                                images: params.initialImages,
                                attachments: turn.attachments,
                            },
                            () => attached.prompt(turn.text, turn.images, params.uiLocale),
                        );
                        workspace.invalidateListCache();
                    }
                } catch (e) {
                    if ((e as { code?: unknown }).code !== ErrorCodes.QueueRecoveryRequired)
                        await rollbackCreatedSession(workspace, meta);
                    throw e;
                }
            }
            const result: CreateSessionResult = {
                sessionId: asSessionId(meta.id),
                filePath: meta.path,
                assistantMessage,
                ...(hasEphemeral && ephemeralMcpServers
                    ? {
                          ephemeralMcpState: ephemeralMcpStateOf(
                              workspace,
                              asSessionId(meta.id),
                              ephemeralMcpServers,
                              wasAttached,
                          ),
                      }
                    : {}),
            };
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionFork",
        true,
        async ({ workspace, params }) => {
            if (workspace.scope.kind !== "local") {
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    "session.fork is only supported in local workspaces",
                );
            }
            const forked = await workspace.forkSession(params.sessionId, {
                entryId: params.entryId,
                position: params.position,
                title: params.title,
                uiLocale: params.uiLocale,
            });
            const forkedIso = new Date(forked.forkedAt).toISOString();
            const result: ForkSessionResult = {
                sessionId: asSessionId(forked.metadata.id),
                filePath: forked.metadata.path,
                name: forked.name,
                createdAt: new Date(forked.metadata.createdAt).toISOString(),
                updatedAt: forkedIso,
                forkedFromSessionId: forked.forkedFromSessionId,
                forkedFromEntryId: forked.forkedFromEntryId,
                messageCount: forked.messageCount,
            };
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionAttach",
        true,
        async ({ server, cwd, workspace, params, connectionId }) => {
            // Before attach: the `attached` frame itself is the first
            // sequenced push a reconnecting client sees, so the ring must be
            // seeded from disk tail before this handler emits anything.
            await server.hydrateSessionEvents(cwd, params.sessionId);
            const ephemeralMcpServers = validateEphemeralMcpServers(params.ephemeralMcpServers);
            const requested =
                ephemeralMcpServers !== undefined && ephemeralMcpServers.length > 0
                    ? ephemeralMcpServers
                    : undefined;
            // Sampled before the attach: it is the only way to tell this call's
            // mount from an overlay that was already live.
            const wasAttached =
                requested !== undefined && workspace.getAttached(params.sessionId) !== undefined;
            const attached = await workspace.attach(params.sessionId, {
                thinkingLevel: params.thinkingLevel,
                ...(requested ? { ephemeralMcpServers: requested } : {}),
                connectionId,
            });
            // A conflicting ephemeral request must not keep this caller's
            // reference: the bridge reports the conflict and abandons the
            // session, so the reference would pin it forever. Read the state
            // and roll the reference back before surfacing the conflict.
            const ephemeralMcpState = requested
                ? ephemeralMcpStateOf(workspace, params.sessionId, requested, wasAttached)
                : undefined;
            if (ephemeralMcpState === "conflict") {
                await workspace.releaseAttachRef(params.sessionId, connectionId);
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    "the session is already attached without the requested MCP servers; detach it elsewhere and retry",
                );
            }
            try {
                // Read after attach so the client can tell a live agent tool call from
                // one orphaned by a previous process exit. A history read alone cannot:
                // both look like a toolCall with no toolResult on disk.
                const result: SessionAttachResult = {
                    attached: true,
                    sessionId: params.sessionId,
                    execution: await attached.getExecutionState(),
                    inFlightAgentToolCallIds: workspace.inFlightAgentToolCallIds(params.sessionId),
                    // Background spawns need a second signal: their tool call says
                    // `ok` from launch, so "not in flight" alone cannot separate a
                    // child that finished from one this process never saw. The
                    // result files can, and they outlive the process.
                    settledBackgroundSubSessionIds: await workspace.settledBackgroundSubSessionIds(
                        params.sessionId,
                    ),
                    ...(() => {
                        const activeSubagentChatRuns = (
                            workspace as {
                                activeSubagentChatRuns?: (
                                    sid: SessionId,
                                ) => SubagentStartedPayload[];
                            }
                        ).activeSubagentChatRuns?.(params.sessionId);
                        return activeSubagentChatRuns === undefined
                            ? {}
                            : { activeSubagentChatRuns };
                    })(),
                    ...(ephemeralMcpState ? { ephemeralMcpState } : {}),
                };
                return result;
            } catch (err) {
                // A read that fails after the mount would otherwise strand this
                // caller's reference on a session it never received.
                await workspace.releaseAttachRef(params.sessionId, connectionId);
                throw err;
            }
        },
        { command: true },
    );

    registerMethod(
        "sessionDetach",
        true,
        async ({ workspace, params, connectionId }) => {
            const stillAttached = await workspace.detach(params.sessionId, connectionId);
            const result: SessionDetachResult = {
                detached: true,
                ...(stillAttached ? { stillAttached: true } : {}),
            };
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionDelete",
        true,
        async ({ workspace, server, params }) => {
            await deleteSessionTree(
                workspace,
                params.sessionId,
                async (sessionId) => {
                    await server
                        .removeSessionArtifacts?.(workspace.workspaceKey, sessionId)
                        .catch(() => log.warn("could not remove deleted session artifacts"));
                    await server.work?.sessionDeleted({
                        workspace: workspace.workspaceKey,
                        sessionId,
                    });
                },
                async (sessionId) => {
                    await server.work?.sessionSkipped({
                        workspace: workspace.workspaceKey,
                        sessionId,
                    });
                },
            );
            // An IM route points at exactly this transcript. Remove it with
            // the delete so neither the flat chat list nor the next inbound
            // message can keep addressing a session that no longer exists.
            await server
                .removeConversationRoute?.(workspace.workspaceKey, params.sessionId)
                .catch((err) => {
                    // The transcript is already gone. A routing.json write failure
                    // must not turn that into a failed delete; startup/list checks
                    // will prune the stale route again.
                    log.warn("failed to remove deleted IM route", workspace.workspaceKey, err);
                });
            const result: SessionDeleteResult = { deleted: true };
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionRename",
        true,
        async ({ workspace, params }) => {
            await workspace.renameSession(params.sessionId, params.name);
            const result: SessionRenameResult = { renamed: true };
            return result;
        },
        { command: true },
    );
}

// ───────── helpers (module-local; not exported) ─────────

/**
 * How this call left the session's MCP overlay. `wasAttached` is sampled before
 * the attach: the requested list is `mounted` when the call brought it up and
 * `unchanged` when an identical overlay was already live — anything else means
 * the session runs without it.
 */
function ephemeralMcpStateOf(
    workspace: WorkspaceRuntime,
    sessionId: SessionId,
    requested: McpServerConfig[],
    wasAttached: boolean,
): EphemeralMcpState {
    if (!workspace.ephemeralMcpServersMatch(sessionId, requested)) return "conflict";
    return wasAttached ? "unchanged" : "mounted";
}

/**
 * Validate the session-scoped MCP list the wire schema only shape-checks.
 * Reuses the config validator so an ephemeral server follows the same id /
 * transport / duplicate rules as a persisted one.
 */
function validateEphemeralMcpServers(
    value: McpServerConfig[] | undefined,
): McpServerConfig[] | undefined {
    if (value === undefined) return undefined;
    try {
        return validateMcpServers(value, "session.ephemeralMcpServers");
    } catch (e) {
        throw new RpcHandlerError(
            ErrorCodes.InvalidParams,
            e instanceof Error ? e.message : String(e),
        );
    }
}

/**
 * rollbackCreatedSession — undoes session.create only when initialPrompt failed before persisting ANY message (attach/model resolution failure).
 * Once user message/tools/partial reply persisted (abort or provider error), deleting would destroy conversation user watched — keep it. Probe failure also keeps session (empty leftover cheap vs unrecoverable delete).
 */
async function rollbackCreatedSession(
    workspace: WorkspaceRuntime,
    meta: JsonlSessionMetadata,
): Promise<void> {
    const sessionId = asSessionId(meta.id);
    try {
        await workspace.deleteEmptySession(sessionId);
    } catch (err) {
        log.error("session.create rollback failed; keeping the session", sessionId, err);
    }
}

/**
 * How long a delete waits for each subagent it aborts to unwind before giving
 * up on that child.
 */
const STOP_CHILD_TIMEOUT_MS = 5_000;

const PRESERVED_AUX_DIRS = new Set(["attachments", "subagent-results"]);

/**
 * Remove a deleted session's aux dir, or keep only `attachments/` and
 * `subagent-results/` when a surviving fork still references them.
 */
async function cleanupAuxDir(auxDir: string, keepSharedDirs: boolean): Promise<void> {
    if (!keepSharedDirs) {
        await rm(auxDir, { recursive: true, force: true });
        return;
    }
    let entries: string[];
    try {
        entries = await readdir(auxDir);
    } catch {
        return;
    }
    let kept = 0;
    for (const entry of entries) {
        if (PRESERVED_AUX_DIRS.has(entry)) {
            kept++;
            continue;
        }
        await rm(join(auxDir, entry), { recursive: true, force: true });
    }
    if (kept === 0) {
        await rm(auxDir, { recursive: true, force: true });
    }
}

/**
 * deleteSessionTree — deletes transcript (repo.delete), subagent descendants' transcripts (never forked main sessions), and <sessionsRoot>/<sid>/ (preserving attachments/ and subagent-results/ while referenced by surviving forks, and GC-ing orphaned ancestor aux dirs).
 */
async function deleteSessionTree(
    workspace: WorkspaceRuntime,
    sessionId: SessionId,
    onDeleted: (sessionId: SessionId) => Promise<void>,
    onSkipped: (sessionId: SessionId) => Promise<void>,
): Promise<void> {
    // Validate the raw RPC id before anything is deleted, not after.
    sessionAuxDir(workspace.sessionsRoot, sessionId);

    const initialList = await workspace.listSessions();
    const factsById = new Map<string, SessionFacts>();
    const readFacts = async (id: string): Promise<SessionFacts> => {
        const cached = factsById.get(id);
        if (cached) return cached;
        const facts =
            (await workspace.getSessionFacts?.(asSessionId(id)).catch(() => undefined)) ?? {};
        factsById.set(id, facts);
        return facts;
    };

    // Post-order list of subagent descendants only: forked main sessions share
    // header.parentSessionId for lineage and must never be cascade-deleted.
    const ordered: SessionId[] = [];
    const seen = new Set<string>();
    const collect = async (id: SessionId): Promise<void> => {
        if (seen.has(id)) return;
        seen.add(id);
        const candidates = initialList.filter((meta) => meta.parentSessionId === id);
        for (const candidate of candidates) {
            const childFacts = await readFacts(candidate.id);
            if (!isHiddenSubagentSession(childFacts, candidate.parentSessionId)) continue;
            await collect(asSessionId(candidate.id));
        }
        ordered.push(id);
    };
    await collect(sessionId);

    // Capture ancestor references before transcripts disappear so orphaned aux
    // directories can be garbage-collected once the last fork is gone.
    const candidateOrphans = new Set<string>();
    for (const id of ordered) {
        const facts = await readFacts(id);
        for (const refId of facts.inheritedSessionIds ?? []) {
            candidateOrphans.add(refId);
        }
    }

    // Abort down the whole tree, not just the root: a grandchild is registered
    // against its own parent, so stopping only the direct children would leave
    // the innermost runs going.
    const stuck = new Set<SessionId>();
    for (const id of ordered) {
        for (const running of await workspace.agentSpawner.stopChildrenOf(
            id,
            STOP_CHILD_TIMEOUT_MS,
        )) {
            stuck.add(running);
        }
    }

    // `workspace.deleteSession` emits `session.deleted`, which other clients and
    // the server's per-session event buffer depend on.
    const deleted: SessionId[] = [];
    for (const id of ordered) {
        if (stuck.has(id)) {
            await onSkipped(id);
            continue;
        }
        await workspace.deleteSession(id);
        deleted.push(id);
        await onDeleted(id);
    }

    // Determine which session aux dirs are still referenced by surviving forks.
    const remaining = await workspace.listSessions();
    const remainingLiveIds = new Set(remaining.map((meta) => meta.id));
    const stillReferencedIds = new Set<string>();
    await Promise.all(
        remaining.map(async (meta) => {
            const facts =
                (await workspace.getSessionFacts?.(asSessionId(meta.id)).catch(() => undefined)) ??
                {};
            for (const refId of facts.inheritedSessionIds ?? []) {
                stillReferencedIds.add(refId);
            }
        }),
    );

    // Last: a child that settles after this point re-creates the directory in
    // its settle path, which is why the abort wait above has to come first.
    for (const id of deleted) {
        await cleanupAuxDir(sessionAuxDir(workspace.sessionsRoot, id), stillReferencedIds.has(id));
    }

    // GC ancestor aux dirs that were kept alive only for now-deleted forks.
    const deletedSet = new Set<string>(deleted);
    for (const refId of candidateOrphans) {
        if (deletedSet.has(refId) || remainingLiveIds.has(refId) || stillReferencedIds.has(refId)) {
            continue;
        }
        try {
            const dir = sessionAuxDir(workspace.sessionsRoot, asSessionId(refId));
            await rm(dir, { recursive: true, force: true });
        } catch {
            // Invalid path segment or already gone; ignore best-effort GC error.
        }
    }
}

/**
 * sessionAuxDir — builds <sessionsRoot>/<sid> path from raw RPC id (schema/asSessionId only reject empty string). Verifies resolved dir is single direct component under sessionsRoot so '../..' id cannot escape root in recursive delete.
 */
function sessionAuxDir(sessionsRoot: string, sessionId: SessionId): string {
    const root = resolve(sessionsRoot);
    const dir = resolve(root, sessionId);
    // A single-segment id resolves to a direct child of root; anything with a
    // separator, a `..`, or a leading `/` lands elsewhere and is rejected here.
    if (dirname(dir) !== root)
        throw new Error(`refusing to delete outside sessionsRoot: ${sessionId}`);
    return dir;
}

async function buildSessionEntry(
    workspace: WorkspaceRuntime,
    m: JsonlSessionMetadata,
    md: SessionFacts,
): Promise<SessionListEntry> {
    const activityAt = await workspace.getSessionActivityAt(asSessionId(m.id)).catch((err) => {
        log.error(
            "getSessionActivityAt failed in session.list; falling back to createdAt",
            m.id,
            err,
        );
        return undefined;
    });
    // Content time, not file mtime: a v3→v4 rewrite (or facts backfill)
    // updates mtime without a new message and would otherwise cluster every
    // upgraded session at "just now". Forked sessions float to the top using
    // `forkedAt`.
    const activityTs =
        typeof activityAt === "number" && Number.isFinite(activityAt) ? activityAt : 0;
    const forkedTs =
        typeof md.forkedAt === "number" && Number.isFinite(md.forkedAt) ? md.forkedAt : 0;
    const rawCreatedAt = new Date(m.createdAt).getTime();
    const createdAtTs = Number.isFinite(rawCreatedAt) ? rawCreatedAt : 0;
    const updatedAtSource = Math.max(activityTs, forkedTs, createdAtTs);
    const updatedAt = new Date(updatedAtSource).toISOString();
    // Served from the scan getSessionActivityAt just ran, so no extra I/O.
    // A size hint must never fail the list — hence the catch, and `?.` for
    // partial workspace stand-ins.
    const messageCount = await workspace
        .getSessionMessageCount?.(asSessionId(m.id))
        .catch(() => undefined);
    const isSubagent = isHiddenSubagentSession(md, m.parentSessionId);
    return {
        ...(messageCount !== undefined ? { messageCount } : {}),
        id: asSessionId(m.id),
        cwd: asWorkspaceId(m.cwd),
        filePath: m.path,
        createdAt: new Date(createdAtTs).toISOString(),
        updatedAt,
        kind: md.kind ?? "main",
        agentType: md.agentType,
        // Expose parentSessionId only for subagents so forked main sessions
        // are never mistaken for child runs by clients or history tools.
        parentSessionId: isSubagent
            ? m.parentSessionId !== undefined
                ? asSessionId(m.parentSessionId)
                : md.parentSessionId !== undefined
                  ? asSessionId(md.parentSessionId)
                  : undefined
            : undefined,
        parentToolCallId: md.parentToolCallId,
        depth: md.depth,
        ...(md.forkedFromSessionId
            ? { forkedFromSessionId: asSessionId(md.forkedFromSessionId) }
            : {}),
        ...(md.forkedFromEntryId ? { forkedFromEntryId: md.forkedFromEntryId } : {}),
        // A corrupt/parse-failed session file must not bring down the whole
        // list — fall back to undefined.
        name: await workspace.getSessionName(asSessionId(m.id)).catch((err) => {
            log.error("getSessionName failed in session.list; leaving untitled", m.id, err);
            return undefined;
        }),
    };
}

/** Sort by (updatedAt ?? createdAt) desc; id desc tiebreaker for stability
 *  across timestamp ties (same-second writes). */
export function sortSessionsDesc(sessions: SessionListEntry[]): SessionListEntry[] {
    return [...sessions].sort((a, b) => {
        const aTime = new Date(a.updatedAt ?? a.createdAt).getTime();
        const bTime = new Date(b.updatedAt ?? b.createdAt).getTime();
        if (bTime !== aTime) return bTime - aTime;
        return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
    });
}

/** Locate the index in a sorted-desc list of the first entry strictly older
 *  than the cursor (by updatedAt, tiebreaker id). Returns 0 if cursor is
 *  absent or no longer matches. */
export function findCursorIndex(
    sorted: SessionListEntry[],
    cursor: SessionListCursor | undefined,
): number {
    if (!cursor) return 0;
    for (let i = 0; i < sorted.length; i++) {
        const s = sorted[i];
        if (!s) continue;
        const sTime = new Date(s.updatedAt ?? s.createdAt).getTime();
        const cTime = new Date(cursor.updatedAt).getTime();
        if (sTime < cTime) return i;
        if (sTime === cTime && s.id < cursor.id) return i;
    }
    return sorted.length;
}

/** Clamp so a misbehaving caller can't ask for an empty page or an unbounded read. */
export function normalizeLimit(limit: number | undefined): number {
    if (!limit || limit <= 0) return SESSION_LIST_DEFAULT_LIMIT;
    return Math.min(limit, SESSION_LIST_MAX_LIMIT);
}

/**
 * Keep the sessions whose title or id contains the query, case-insensitively.
 *
 * Title first, id second: the sidebar shows `name ?? id.slice(0, 8)`, so an
 * untitled session is searchable by the id prefix it displays. An empty or
 * whitespace-only query is no filter at all.
 */
function filterSessionsByQuery(
    sessions: SessionListEntry[],
    query: string | undefined,
): SessionListEntry[] {
    const needle = query?.trim().toLowerCase();
    if (!needle) return sessions;
    return sessions.filter(
        (s) => (s.name ?? "").toLowerCase().includes(needle) || s.id.toLowerCase().includes(needle),
    );
}
