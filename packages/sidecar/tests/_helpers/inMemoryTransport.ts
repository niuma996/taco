import type { ServerFrame, Transport } from "../../src/server/transport.ts";

export class InMemoryTransport implements Transport {
    readonly sent: ServerFrame[] = [];
    private handler?: (raw: string) => void;
    private countWaiters: { target: number; resolve: (f: ServerFrame[]) => void }[] = [];
    private frameWaiters: {
        predicate: (f: ServerFrame) => boolean;
        resolve: (f: ServerFrame) => void;
    }[] = [];

    async open(): Promise<void> {}

    async send(frame: ServerFrame): Promise<void> {
        this.sent.push(frame);
        // Wakes waiters that have already met their target count (promise+resolver queue, not polling).
        this.countWaiters = this.countWaiters.filter((w) => {
            if (this.sent.length >= w.target) {
                w.resolve(this.sent.slice(0, w.target));
                return false;
            }
            return true;
        });
        if (this.frameWaiters.length > 0) {
            const matched = this.frameWaiters.filter((w) => w.predicate(frame));
            if (matched.length > 0) {
                this.frameWaiters = this.frameWaiters.filter((w) => !matched.includes(w));
                for (const w of matched) w.resolve(frame);
            }
        }
    }

    onRequest(handler: (raw: string) => void): void {
        this.handler = handler;
    }

    async close(): Promise<void> {}

    /** Simulates an incoming client request. */
    simulateRequest(raw: string): void {
        this.handler?.(raw);
    }

    /** Returns the last N frames; defaults to all. */
    latestFrames(n?: number): ServerFrame[] {
        return n ? this.sent.slice(-n) : this.sent;
    }

    /** Waits until sent count reaches target (event-driven, not polling). */
    async waitForPushCount(target: number, timeoutMs = 2000): Promise<ServerFrame[]> {
        if (this.sent.length >= target) return this.sent.slice(0, target);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(
                () =>
                    reject(
                        new Error(`timeout waiting for ${target} pushes, got ${this.sent.length}`),
                    ),
                timeoutMs,
            );
            this.countWaiters.push({
                target,
                resolve: (f) => {
                    clearTimeout(timer);
                    resolve(f);
                },
            });
        });
    }

    /**
     * Waits for the first frame matching the predicate, including frames that
     * already arrived. Count-based waits compute their target after the request
     * is sent, so a response pushed together with unrelated broadcasts can skip
     * the target forever; matching by content has no such race.
     */
    async waitForFrame(
        predicate: (frame: ServerFrame) => boolean,
        timeoutMs = 5000,
    ): Promise<ServerFrame> {
        const existing = this.sent.find(predicate);
        if (existing) return existing;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(
                () =>
                    reject(new Error(`timeout waiting for frame after ${this.sent.length} pushes`)),
                timeoutMs,
            );
            this.frameWaiters.push({
                predicate,
                resolve: (f) => {
                    clearTimeout(timer);
                    resolve(f);
                },
            });
        });
    }
}
