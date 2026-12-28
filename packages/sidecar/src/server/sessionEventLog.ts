import type { ServerPush, SessionId, WorkspaceId } from "@taco-ai/protocol";
import { type DurablePushLog, latestContiguousSuffix } from "./durablePushLog.ts";

export interface SessionEventReplay {
    events: ServerPush[];
    firstSeq: number;
    lastSeq: number;
    resetRequired: boolean;
}

interface SessionStream {
    nextSeq: number;
    events: ServerPush[];
}

/**
 * Bounded replay log for session push frames. The in-memory ring is the
 * working set; when a `DurablePushLog` is supplied, frames are also buffered
 * to a per-session disk tail and `hydrate` can restore the ring (and seq
 * continuity) after a process restart. See `docs/sidecar-protocol.md`
 * "Session Event Replay".
 */
export class SessionEventLog {
    private readonly streams = new Map<string, SessionStream>();
    private readonly hydrating = new Map<string, { promise: Promise<void>; cancelled: boolean }>();

    constructor(
        private readonly capacity = 512,
        private readonly durable?: DurablePushLog,
    ) {}

    append(
        workspace: WorkspaceId,
        session: SessionId,
        create: (seq: number) => ServerPush,
    ): ServerPush {
        const stream = this.getStream(workspace, session);
        const event = create(stream.nextSeq++);
        stream.events.push(event);
        if (stream.events.length > this.capacity) stream.events.shift();
        // `this` is the append claim token: seqs are numbered per ring, so the
        // tail admits frames from exactly one ring. See DurablePushLog.claim.
        this.durable?.scheduleAppend(event, this);
        return event;
    }

    /**
     * SessionEventLog.hydrate — seeds in-memory ring from durable disk tail after restart (no-op while live; next append continues at tail last seq+1 so pre-restart cursors see contiguous frames). Deduplicates concurrent calls per key and never overwrites a stream that received live events while disk I/O was in flight.
     */
    async hydrate(workspace: WorkspaceId, session: SessionId): Promise<void> {
        const durable = this.durable;
        if (!durable) return;
        const key = keyFor(workspace, session);
        const existing = this.streams.get(key);
        if (existing && existing.events.length > 0) return;
        const inflight = this.hydrating.get(key);
        if (inflight) return inflight.promise;

        const state = { cancelled: false, promise: Promise.resolve() };
        state.promise = (async () => {
            const tail = latestContiguousSuffix(
                await durable.loadTail(workspace, session, this.capacity, this),
                (frame) => frame.seq,
            );
            if (tail.length === 0) return;
            // Re-check after async I/O: never overwrite a stream that received
            // live events or was cleared while loadTail was pending.
            if (state.cancelled) return;
            const live = this.streams.get(key);
            if (live && live.events.length > 0) return;
            const lastSeq = tail.at(-1)?.seq;
            if (lastSeq === undefined) return;
            this.streams.set(key, { nextSeq: lastSeq + 1, events: tail });
        })().finally(() => {
            if (this.hydrating.get(key) === state) this.hydrating.delete(key);
        });
        this.hydrating.set(key, state);
        return state.promise;
    }

    /**
     * Replay events newer than afterSeq: returns {resetRequired:true, events:[]} when afterSeq < firstSeq-1 (capacity eviction or aged-out tombstone lost requested events) or afterSeq > lastSeq (cursor ahead of a reset stream epoch). Caller resets state and pulls snapshot.
     * Process-local best-effort; canonical history on disk. Full contract in docs/sidecar-protocol.md 'Session Event Replay'.
     */
    replay(workspace: WorkspaceId, session: SessionId, afterSeq: number): SessionEventReplay {
        const stream = this.streams.get(keyFor(workspace, session));
        if (!stream || stream.events.length === 0) {
            return { events: [], firstSeq: 1, lastSeq: 0, resetRequired: afterSeq > 0 };
        }
        const firstSeq = stream.events[0]?.seq ?? stream.nextSeq;
        const lastSeq = stream.events.at(-1)?.seq ?? firstSeq - 1;
        if (afterSeq < firstSeq - 1 || afterSeq > lastSeq) {
            return { events: [], firstSeq, lastSeq, resetRequired: true };
        }
        return {
            events: stream.events.filter((event) => (event.seq ?? 0) > afterSeq),
            firstSeq,
            lastSeq,
            resetRequired: false,
        };
    }

    lastSeq(workspace: WorkspaceId, session: SessionId): number {
        const stream = this.streams.get(keyFor(workspace, session));
        return stream ? stream.nextSeq - 1 : 0;
    }

    clearSession(workspace: WorkspaceId, session: SessionId): void {
        const key = keyFor(workspace, session);
        const pending = this.hydrating.get(key);
        if (pending) {
            pending.cancelled = true;
            this.hydrating.delete(key);
        }
        this.streams.delete(key);
        // The session is gone — its tail is garbage. Process-level `clear()`
        // deliberately keeps disk state: that reset is exactly what hydrate
        // exists to recover from.
        this.durable?.remove(workspace, session);
    }

    /**
     * Drain the disk tail on graceful shutdown, then hand this ring's stream
     * claims back so a reconnecting client can take them over. No-op without a
     * durable log. See `DurablePushLog.flush` for why awaiting the chain is not
     * enough, and `DurablePushLog.claim` for the ownership rule.
     */
    async flushDurable(): Promise<void> {
        if (!this.durable) return;
        await this.durable.flush();
        this.durable.releaseOwner(this);
    }

    clearWorkspace(workspace: WorkspaceId): void {
        const prefix = `${workspace}\u0000`;
        for (const key of this.streams.keys()) {
            if (key.startsWith(prefix)) this.streams.delete(key);
        }
        for (const [key, pending] of this.hydrating) {
            if (key.startsWith(prefix)) {
                pending.cancelled = true;
                this.hydrating.delete(key);
            }
        }
    }

    clear(): void {
        for (const pending of this.hydrating.values()) pending.cancelled = true;
        this.hydrating.clear();
        this.streams.clear();
    }

    private getStream(workspace: WorkspaceId, session: SessionId): SessionStream {
        const key = keyFor(workspace, session);
        let stream = this.streams.get(key);
        if (!stream) {
            stream = { nextSeq: 1, events: [] };
            this.streams.set(key, stream);
        }
        return stream;
    }
}

function keyFor(workspace: WorkspaceId, session: SessionId): string {
    return `${workspace}\u0000${session}`;
}
