/**
 * WorkPushAdapter — emits work.changed invalidation push (not delta: desktop re-pulls work.list); bursts folded into one frame since Work settles/delivers/retries many times per second.
 * Process-level frame (Work outlives session): no workspace/session, not appended to session replay log, never sent to IM.
 */

import { PushMethods, type ServerPush, WORKSPACE_ANY } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { makePushFrame } from "./push.ts";

const log = createLogger("sidecar.work.push");

/** Longest a change waits before it is announced. */
const WORK_PUSH_COALESCE_MS = 100;

export class WorkPushAdapter {
    private pending = false;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private closed = false;

    constructor(
        private readonly send: (frame: ServerPush) => void | Promise<void>,
        private readonly windowMs: number = WORK_PUSH_COALESCE_MS,
    ) {}

    /** Record that a Work changed; the frame goes out when the window closes. */
    changed(): void {
        if (this.closed) return;
        this.pending = true;
        if (this.timer !== undefined) return;
        this.timer = setTimeout(() => this.flush(), this.windowMs);
        // A pending announcement must not hold the process open.
        this.timer.unref?.();
    }

    /** Send what is gathered now. Exposed so shutdown and tests need no timer. */
    flush(): void {
        this.clearTimer();
        if (!this.pending) return;
        this.pending = false;
        try {
            this.send(
                makePushFrame({
                    method: PushMethods.WorkChanged,
                    workspace: WORKSPACE_ANY,
                    params: {},
                }),
            )?.catch?.((e: unknown) => {
                // Fired from a timer: a rejected transport write must be logged,
                // not left as an unhandled rejection.
                log.error(`work.changed push failed: ${String(e)}`);
            });
        } catch (e) {
            log.error(`work.changed push threw: ${String(e)}`);
        }
    }

    close(): void {
        this.closed = true;
        this.clearTimer();
        this.pending = false;
    }

    private clearTimer(): void {
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
    }
}
