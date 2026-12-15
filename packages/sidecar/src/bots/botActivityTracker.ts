/**
 * BotActivityTracker — process-wide per-bot live activity aggregator.
 *
 * Tracks concurrent activity slots across surfaces (bot groups, desktop DM,
 * scheduled jobs, delegations, IM bindings, peer DM, onboarding) and emits
 * `bots.status` pushes only when a bot's aggregate state changes.
 */

import type { BotLiveState, BotStatusOrigin, BotStatusParams } from "@taco-ai/protocol";

const STATE_PRIORITY: Readonly<Record<BotLiveState, number>> = {
    idle: 0,
    thinking: 1,
    speaking: 2,
    error: 3,
};

const DEFAULT_ERROR_RESET_MS = 8_000;

export interface BotActivitySlot {
    readonly botId: string;
    readonly origin: BotStatusOrigin;
    readonly slotId: string;
}

interface SlotEntry {
    readonly origin: BotStatusOrigin;
    readonly state: BotLiveState;
    readonly error?: string;
}

export interface BotActivityTrackerDeps {
    readonly emit: (params: BotStatusParams) => void;
    readonly errorResetMs?: number;
}

function slotKeyOf(slot: Pick<BotActivitySlot, "origin" | "slotId">): string {
    return `${slot.origin}:${slot.slotId}`;
}

export class BotActivityTracker {
    private readonly slotsByBot = new Map<string, Map<string, SlotEntry>>();
    private readonly lastEmittedByBot = new Map<string, BotLiveState>();
    private readonly errorTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly errorResetMs: number;

    constructor(private readonly deps: BotActivityTrackerDeps) {
        this.errorResetMs = deps.errorResetMs ?? DEFAULT_ERROR_RESET_MS;
    }

    /** Record one slot's state and push only if the bot's aggregate state changed. */
    set(slot: BotActivitySlot, state: BotLiveState, error?: string): void {
        const key = slotKeyOf(slot);
        const timerKey = `${slot.botId}\0${key}`;
        this.clearTimer(timerKey);

        let botSlots = this.slotsByBot.get(slot.botId);
        if (state === "idle") {
            botSlots?.delete(key);
            if (botSlots && botSlots.size === 0) {
                this.slotsByBot.delete(slot.botId);
            }
        } else {
            if (!botSlots) {
                botSlots = new Map();
                this.slotsByBot.set(slot.botId, botSlots);
            }
            botSlots.set(key, {
                origin: slot.origin,
                state,
                ...(error !== undefined ? { error } : {}),
            });
            // Group turns manage their own ERROR_STATUS_RESET_MS timer in BotGroupCoordinator;
            // non-group slots auto-reset here so transient failures never pin an avatar to error.
            if (state === "error" && slot.origin !== "bot-group" && this.errorResetMs > 0) {
                const timer = setTimeout(() => {
                    this.errorTimers.delete(timerKey);
                    this.set(slot, "idle");
                }, this.errorResetMs);
                timer.unref?.();
                this.errorTimers.set(timerKey, timer);
            }
        }

        this.reconcile(slot.botId, slot.origin);
    }

    /** Clear all slots and pending timers for a deleted bot. */
    clear(botId: string): void {
        const botSlots = this.slotsByBot.get(botId);
        if (botSlots) {
            for (const key of botSlots.keys()) {
                this.clearTimer(`${botId}\0${key}`);
            }
            this.slotsByBot.delete(botId);
        }
        const prev = this.lastEmittedByBot.get(botId);
        this.lastEmittedByBot.delete(botId);
        if (prev !== undefined && prev !== "idle") {
            this.deps.emit({ botId, state: "idle" });
        }
    }

    /** Snapshot all currently non-idle bots for client hydration on connect or workspace switch. */
    snapshot(): Record<string, BotLiveState> {
        const out: Record<string, BotLiveState> = {};
        for (const botId of this.slotsByBot.keys()) {
            const agg = this.computeAggregate(botId);
            if (agg.state !== "idle") {
                out[botId] = agg.state;
            }
        }
        return out;
    }

    /** Cancel all pending error-reset timers on server shutdown. */
    stop(): void {
        for (const timer of this.errorTimers.values()) {
            clearTimeout(timer);
        }
        this.errorTimers.clear();
        this.slotsByBot.clear();
        this.lastEmittedByBot.clear();
    }

    private clearTimer(timerKey: string): void {
        const existing = this.errorTimers.get(timerKey);
        if (existing !== undefined) {
            clearTimeout(existing);
            this.errorTimers.delete(timerKey);
        }
    }

    private computeAggregate(botId: string): {
        state: BotLiveState;
        origin?: BotStatusOrigin;
        error?: string;
    } {
        const botSlots = this.slotsByBot.get(botId);
        if (!botSlots || botSlots.size === 0) {
            return { state: "idle" };
        }
        let best: SlotEntry | undefined;
        for (const entry of botSlots.values()) {
            if (!best || STATE_PRIORITY[entry.state] > STATE_PRIORITY[best.state]) {
                best = entry;
            }
        }
        if (!best) return { state: "idle" };
        return {
            state: best.state,
            origin: best.origin,
            ...(best.error !== undefined ? { error: best.error } : {}),
        };
    }

    private reconcile(botId: string, fallbackOrigin: BotStatusOrigin): void {
        const next = this.computeAggregate(botId);
        const prev = this.lastEmittedByBot.get(botId) ?? "idle";
        if (next.state === prev) return;

        if (next.state === "idle") {
            this.lastEmittedByBot.delete(botId);
        } else {
            this.lastEmittedByBot.set(botId, next.state);
        }
        this.deps.emit({
            botId,
            state: next.state,
            origin: next.origin ?? fallbackOrigin,
            ...(next.error !== undefined ? { error: next.error } : {}),
        });
    }
}
