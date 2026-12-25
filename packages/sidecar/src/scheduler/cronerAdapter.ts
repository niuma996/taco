/**
 * Thin timer adapter over croner / setInterval exposing { stop, nextRun } (interval nextRun is an estimated next-fire bound) so croner major bumps touch one file and tests stub scheduleNext without cron semantics.
 */

import { MAX_JOB_INTERVAL_MS } from "@taco-ai/protocol";
import { Cron } from "croner";
import type { ScheduleSpec } from "./types.ts";

export interface ScheduledHandle {
    stop(): void;
    nextRun(): Date | null;
}

/** Schedule `cb` according to `spec`. The returned handle MUST be stopped
 *  when the job is removed / disabled — leaking timers is a real risk
 *  with croner (each `Cron` keeps an internal Timeout + tick interval). */
export function scheduleNext(spec: ScheduleSpec, cb: () => void): ScheduledHandle {
    if (spec.kind === "interval") {
        let nextFireMs = Date.now() + spec.ms;
        if (spec.ms <= MAX_JOB_INTERVAL_MS) {
            const handle = setInterval(() => {
                nextFireMs = Date.now() + spec.ms;
                cb();
            }, spec.ms);
            return {
                stop: () => clearInterval(handle),
                // Estimated next fire: advances only when the interval fires, never per read.
                nextRun: () => new Date(nextFireMs),
            };
        }
        // Defensively chain setTimeout chunks for legacy on-disk intervals > 32-bit max.
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
            if (stopped) return;
            const remaining = nextFireMs - Date.now();
            if (remaining <= 0) {
                nextFireMs = Date.now() + spec.ms;
                cb();
                arm();
                return;
            }
            timer = setTimeout(arm, Math.min(remaining, MAX_JOB_INTERVAL_MS));
        };
        arm();
        return {
            stop: () => {
                stopped = true;
                if (timer !== undefined) clearTimeout(timer);
                timer = undefined;
            },
            nextRun: () => new Date(nextFireMs),
        };
    }
    const cron = new Cron(spec.expr, spec.tz ? { timezone: spec.tz } : {}, cb);
    return {
        stop: () => cron.stop(),
        nextRun: () => cron.nextRun(),
    };
}

/**
 * nextFireAfter — next fire strictly after from (interval: from+ms; cron: non-running Cron instance only calling nextRun(from)) used for downtime missed-fire replay.
 * undefined when no future fire (callers treat as no missed fire, not error). No timer side effects (no callback passed to Cron).
 */
export function nextFireAfter(spec: ScheduleSpec, from: Date): Date | undefined {
    if (spec.kind === "interval") {
        const next = new Date(from.getTime() + spec.ms);
        return Number.isFinite(next.getTime()) ? next : undefined;
    }
    try {
        const cron = new Cron(spec.expr, spec.tz ? { timezone: spec.tz } : {});
        return cron.nextRun(from) ?? undefined;
    } catch {
        // Bad cron expression: surface as "no missed fire" rather than
        // crashing the boot. The next regular attach will fail to
        // schedule and the user will see the error in history.
        return undefined;
    }
}
