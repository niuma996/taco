/**
 * Concurrency gate for live animated bot avatars.
 *
 * `open-bot-avatar/dom` already owns the shared rAF clock, 30fps cap for small
 * slots, IntersectionObserver, visibility pause, and prefers-reduced-motion.
 * This scheduler adds the global concurrency cap (at most MAX_LIVE_AVATARS
 * animated instances simultaneously), prioritized by `error > speaking > thinking`.
 */

import type { BotLiveState } from "@taco-ai/protocol";

const MAX_LIVE_AVATARS = 8;

const PRIORITY: Readonly<Record<BotLiveState, number>> = {
    idle: 0,
    thinking: 1,
    speaking: 2,
    error: 3,
};

interface LeaseEntry {
    readonly id: number;
    state: BotLiveState | undefined;
    forceAnimate: boolean;
    /** Hover expression. Below every live state, so a turn always wins the slot. */
    notice: boolean;
    priority: number;
    readonly onGrantChange: (granted: boolean) => void;
    granted: boolean;
}

export class AvatarAnimationScheduler {
    private readonly entries = new Map<number, LeaseEntry>();
    private nextId = 1;

    constructor(private readonly maxLive = MAX_LIVE_AVATARS) {}

    /** Register a candidate for live animation; returns an update/release handle. */
    acquire(
        state: BotLiveState | undefined,
        forceAnimate: boolean,
        onGrantChange: (granted: boolean) => void,
    ): {
        update: (nextState: BotLiveState | undefined, nextForce: boolean) => void;
        setNotice: (active: boolean) => void;
        release: () => void;
    } {
        const id = this.nextId++;
        const entry: LeaseEntry = {
            id,
            state,
            forceAnimate,
            notice: false,
            priority: computePriority(state, forceAnimate, false),
            onGrantChange,
            granted: false,
        };
        this.entries.set(id, entry);
        this.rebalance();

        const apply = () => {
            const nextPriority = computePriority(entry.state, entry.forceAnimate, entry.notice);
            if (entry.priority === nextPriority) return;
            entry.priority = nextPriority;
            this.rebalance();
        };

        return {
            update: (nextState, nextForce) => {
                entry.state = nextState;
                entry.forceAnimate = nextForce;
                apply();
            },
            setNotice: (active) => {
                if (!this.entries.has(id) || entry.notice === active) return;
                entry.notice = active;
                apply();
            },
            release: () => {
                if (!this.entries.delete(id)) return;
                this.rebalance();
            },
        };
    }

    private rebalance(): void {
        const eligible = [...this.entries.values()]
            .filter((e) => e.priority > 0)
            .sort((a, b) => b.priority - a.priority || a.id - b.id);

        const winners = new Set<number>(eligible.slice(0, this.maxLive).map((e) => e.id));
        for (const entry of this.entries.values()) {
            const nextGranted = winners.has(entry.id);
            if (entry.granted !== nextGranted) {
                entry.granted = nextGranted;
                entry.onGrantChange(nextGranted);
            }
        }
    }
}

function computePriority(
    state: BotLiveState | undefined,
    forceAnimate: boolean,
    notice: boolean,
): number {
    if (forceAnimate) return 10;
    const live = state ? PRIORITY[state] : 0;
    if (live > 0) return live;
    return notice ? 0.5 : 0;
}

export const avatarAnimationScheduler = new AvatarAnimationScheduler();
