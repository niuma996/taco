import type { ServerPush, SessionId, WorkspaceId } from "@taco-ai/protocol";
import type { DurablePushLog } from "./durablePushLog.ts";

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
     * SessionEventLog.hydrate — seeds in-memory ring from durable disk tail after restart (no-op while live; next append continues at tail last seq+1 so pre-restart cursors see contiguous frames). Missing/empty tail leaves seq at 1 start.
     */
    async hydrate(workspace: WorkspaceId, session: SessionId): Promise<void> {
        if (!this.durable) return;
        const key = keyFor(workspace, session);
        const existing = this.streams.get(key);
        if (existing && existing.events.length > 0) return;
        const tail = await this.durable.loadTail(workspace, session, this.capacity, this);
        if (tail.length === 0) return;
        const lastSeq = tail.at(-1)?.seq;
        if (lastSeq === undefined) return;
        this.streams.set(key, { nextSeq: lastSeq + 1, events: tail });
    }

    /**
     * Replay events newer than afterSeq: returns {resetRequired:true, events:[]} when afterSeq < firstSeq-1 (capacity eviction or aged-out tombstone lost requested events). Caller resets state and pulls from returned firstSeq; gap unrecoverable via replay.
     * Process-local best-effort; canonical history on disk. Full contract in docs/sidecar-protocol.md 'Session Event Replay'.
     */
    replay(workspace: WorkspaceId, session: SessionId, afterSeq: number): SessionEventReplay {
        const stream = this.streams.get(keyFor(workspace, session));
        if (!stream || stream.events.length === 0) {
            return { events: [], firstSeq: 1, lastSeq: 0, resetRequired: afterSeq > 0 };
        }
        const firstSeq = stream.events[0]?.seq ?? stream.nextSeq;
        const lastSeq = stream.events.at(-1)?.seq ?? firstSeq - 1;
        if (afterSeq < firstSeq - 1) {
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
        this.streams.delete(keyFor(workspace, session));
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
    }

    clear(): void {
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
