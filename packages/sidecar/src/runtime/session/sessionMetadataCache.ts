/**
 * In-memory and disk-backed session metadata cache for `SessionRegistry`.
 *
 * Hydrates session title, facts, title provenance, last message activity, and
 * message count in a single JSONL inspection pass (or hits the mtime-validated
 * persisted index on cold start), with debounced background index persistence.
 */

import type { SessionId, WorkspaceId } from "@taco-ai/protocol";
import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import type { JsonlSessionMetadata, JsonlSessionRepo } from "../pi/types.ts";
import { SESSION_FACTS, type SessionFacts } from "./sessionFacts.ts";
import {
    loadSessionMetadataIndex,
    type PersistedSessionMetadata,
    saveSessionMetadataIndex,
    sessionMetadataIndexPath,
} from "./sessionMetadataIndex.ts";
import { SESSION_TITLE_SOURCE, type TitleSource } from "./sessionTitleSource.ts";

const log = createLogger("sidecar.sessionRegistry");

export interface SessionMetadataCacheDeps {
    readonly sessionsRoot: string;
    readonly sessionCwd: WorkspaceId;
    readonly repo: JsonlSessionRepo;
    readonly openSession: (sessionId: SessionId) => Promise<JsonlSessionMetadata>;
    readonly getCachedListIds: () => Set<string> | undefined;
}

export class SessionMetadataCache {
    /**
     * sessionId -> user-defined title (last name value written).
     * Same lifecycle as the list cache: create/delete go through clear();
     * rename updates a single entry in place (avoids N repo.open calls on next list).
     */
    private readonly nameCache = new Map<SessionId, string | undefined>();

    /**
     * sessionId -> last facts record written. Populated together with the
     * name cache by the single-pass JSONL scan, so `session.list` pays one
     * stream scan per session rather than one for the title and another for
     * the facts.
     */
    private readonly factsCache = new Map<SessionId, SessionFacts>();

    /**
     * sessionId -> who last set the session's title ("placeholder" / "summary"
     * vs explicit "user" rename). `undefined` (cache miss aside) means no
     * provenance was ever recorded — treated as "user" by callers so a
     * pre-existing title is never silently overwritten.
     */
    private readonly titleSourceCache = new Map<SessionId, TitleSource | undefined>();

    /**
     * sessionId -> last user-visible message timestamp (epoch ms). Same scan
     * as name/facts; the list sorts on this instead of file mtime, which a
     * v3->v4 rewrite would otherwise bump.
     */
    private readonly activityCache = new Map<SessionId, number | undefined>();

    /** sessionId -> message records in the file. Same scan; see getMessageCount. */
    private readonly messageCountCache = new Map<SessionId, number>();

    /**
     * Disk-backed copy of the scan caches above, loaded lazily and validated
     * per entry against the session file's current mtime, so a cold daemon
     * only rescans files that changed since the last run.
     */
    private metadataIndexPromise: Promise<Map<SessionId, PersistedSessionMetadata>> | undefined;
    private metadataIndexMap: Map<SessionId, PersistedSessionMetadata> | undefined;
    private metadataIndexSaveTimer: ReturnType<typeof setTimeout> | undefined;
    private metadataIndexDirty = false;

    constructor(private readonly deps: SessionMetadataCacheDeps) {}

    clear(): void {
        this.nameCache.clear();
        this.factsCache.clear();
        this.activityCache.clear();
        this.titleSourceCache.clear();
        this.messageCountCache.clear();
    }

    setTitle(sessionId: SessionId, name: string, source: TitleSource): void {
        this.nameCache.set(sessionId, name);
        this.titleSourceCache.set(sessionId, source);
    }

    setFacts(sessionId: SessionId, facts: SessionFacts): void {
        this.factsCache.set(sessionId, facts);
    }

    getCachedFacts(sessionId: SessionId): SessionFacts | undefined {
        return this.factsCache.get(sessionId);
    }

    noteSessionKind(sessionId: SessionId, kind: "main" | "subagent"): void {
        this.factsCache.set(sessionId, {
            ...(this.factsCache.get(sessionId) ?? {}),
            kind,
        });
    }

    async getName(sessionId: SessionId): Promise<string | undefined> {
        if (this.nameCache.has(sessionId)) {
            return this.nameCache.get(sessionId);
        }
        await this.hydrate(sessionId);
        return this.nameCache.get(sessionId);
    }

    async getTitleSource(sessionId: SessionId): Promise<TitleSource | undefined> {
        if (this.titleSourceCache.has(sessionId)) {
            return this.titleSourceCache.get(sessionId);
        }
        await this.hydrate(sessionId);
        return this.titleSourceCache.get(sessionId);
    }

    async getFacts(sessionId: SessionId): Promise<SessionFacts> {
        if (this.factsCache.has(sessionId)) {
            return this.factsCache.get(sessionId) ?? {};
        }
        await this.hydrate(sessionId);
        return this.factsCache.get(sessionId) ?? {};
    }

    async getActivityAt(sessionId: SessionId): Promise<number | undefined> {
        if (this.activityCache.has(sessionId)) {
            return this.activityCache.get(sessionId);
        }
        await this.hydrate(sessionId);
        return this.activityCache.get(sessionId);
    }

    async getMessageCount(sessionId: SessionId): Promise<number | undefined> {
        if (this.messageCountCache.has(sessionId)) {
            return this.messageCountCache.get(sessionId);
        }
        await this.hydrate(sessionId);
        return this.messageCountCache.get(sessionId);
    }

    /** One JSONL scan fills name, facts, activity, title-source and count caches together. */
    private async hydrate(sessionId: SessionId): Promise<void> {
        const meta = await this.deps.openSession(sessionId);
        // Persisted index hit: every mutation path bumps the file mtime, so an
        // entry recorded with the file's current mtime cannot be stale. meta
        // comes from repo.list / fileInfo captured before this scan would run,
        // so its mtime is never newer than the content — a mid-scan mutation
        // lands in the safe direction (mismatch -> rescan next time).
        const index = await this.metadataIndex();
        const persisted = index.get(sessionId);
        if (persisted && persisted.modifiedAt === meta.modifiedAt) {
            this.nameCache.set(sessionId, persisted.name);
            this.factsCache.set(sessionId, persisted.facts);
            this.activityCache.set(sessionId, persisted.activityAt);
            this.messageCountCache.set(sessionId, persisted.messageCount);
            this.titleSourceCache.set(sessionId, persisted.titleSource);
            return;
        }
        const inspected = await this.deps.repo.inspect(
            meta,
            {
                values: [SESSION_FACTS, SESSION_TITLE_SOURCE],
                includeMessageStats: true,
            },
            harnessContext,
        );
        const name = inspected.name?.trim() || undefined;
        const rawFacts = inspected.getValue(SESSION_FACTS);
        const facts: SessionFacts =
            rawFacts !== undefined && typeof rawFacts === "object" && rawFacts !== null
                ? rawFacts
                : {};
        const rawTitleSource = inspected.getValue(SESSION_TITLE_SOURCE);
        const titleSource: TitleSource | undefined =
            rawTitleSource === "placeholder" ||
            rawTitleSource === "summary" ||
            rawTitleSource === "user"
                ? rawTitleSource
                : undefined;
        const activityAt = inspected.activityAt;
        const messageCount = inspected.messageCount ?? 0;
        this.nameCache.set(sessionId, name);
        this.factsCache.set(sessionId, facts);
        this.activityCache.set(sessionId, activityAt);
        this.messageCountCache.set(sessionId, messageCount);
        this.titleSourceCache.set(sessionId, titleSource);
        index.set(sessionId, {
            name,
            facts,
            activityAt,
            titleSource,
            messageCount,
            modifiedAt: meta.modifiedAt,
        });
        this.scheduleMetadataIndexSave();
    }

    private metadataIndex(): Promise<Map<SessionId, PersistedSessionMetadata>> {
        // Single shared promise: session.list hydrates every session
        // concurrently, and each must await the same one-file read rather
        // than pile up N reads of the same index.
        this.metadataIndexPromise ??= loadSessionMetadataIndex(
            sessionMetadataIndexPath(this.deps.sessionsRoot, this.deps.sessionCwd),
        ).then((map) => {
            this.metadataIndexMap = map;
            return map;
        });
        return this.metadataIndexPromise;
    }

    /**
     * Debounced, unref'd persist: a session.list scan marks hundreds of
     * entries dirty in one tick, and the daemon must be able to exit without
     * flushing (a lost write only means the next cold start rescans).
     */
    private scheduleMetadataIndexSave(): void {
        this.metadataIndexDirty = true;
        if (this.metadataIndexSaveTimer) return;
        this.metadataIndexSaveTimer = setTimeout(() => {
            this.metadataIndexSaveTimer = undefined;
            if (!this.metadataIndexDirty || !this.metadataIndexMap) return;
            this.metadataIndexDirty = false;
            // Prune entries whose session file is gone — deletes never rewrite
            // the file, so mtime validation alone keeps them forever. The
            // cached list is the full set when present; without it we keep
            // everything rather than risk dropping live entries.
            const keepIds = this.deps.getCachedListIds();
            void saveSessionMetadataIndex(
                sessionMetadataIndexPath(this.deps.sessionsRoot, this.deps.sessionCwd),
                this.metadataIndexMap,
                keepIds,
            ).catch((err) => log.warn("failed to persist session metadata index", err));
        }, 250);
        this.metadataIndexSaveTimer.unref?.();
    }
}
