/**
 * Per-group relay gate & draft delta coalescing helpers for `BotGroupCoordinator`.
 *
 * Centralizes group-level relay latching (`awaitingUserInput`), monotonic wave
 * epochs (`relayEpoch`), per-wave bot-to-bot relay turn budgets, causal relay
 * depth resolution, and `draftDelta` burst coalescing.
 */

import type { BotGroupMessage, BotGroupProfile } from "@taco-ai/protocol";

export interface RelayGateEvaluation {
    readonly relayPaused: boolean;
    readonly alreadyLatched: boolean;
    readonly crossGroupTruncated: boolean;
    readonly sameGroupTruncated: boolean;
    readonly relayTruncated: boolean;
    readonly shouldScheduleWakeups: boolean;
}

/**
 * Resolve the effective causal trigger depth for a member turn.
 *
 * Only bot-triggered turns inherit deeper sibling bot replies from `delta`
 * (stopping at the most recent user message). User-triggered turns stay at
 * `trigger.relayDepth` (0) so parallel direct answers to a user `@a @b` message
 * are not prematurely bumped to depth 2.
 */
export function resolveEffectiveTriggerDepth(
    trigger: BotGroupMessage,
    delta: readonly BotGroupMessage[],
): number {
    let maxDepth = trigger.relayDepth;
    if (trigger.sender.kind !== "bot") return maxDepth;
    for (let i = delta.length - 1; i >= 0; i--) {
        const msg = delta[i];
        if (msg.sender.kind === "user") break;
        if (msg.sender.kind === "bot" && msg.relayDepth > maxDepth) {
            maxDepth = msg.relayDepth;
        }
    }
    return maxDepth;
}

/** Max bot-to-bot relay turns allowed within one user-initiated wave. */
export function waveRelayBudget(group: BotGroupProfile, memberCount: number): number {
    if (group.relayLimit <= 0) return 0;
    return group.relayLimit + Math.max(0, memberCount - 1);
}

interface GroupRelayState {
    awaitingUserInput: boolean;
    epoch: number;
    waveRelayTurns: number;
}

/**
 * Owns per-group relay latch state, wave epoch invalidation, and relay turn
 * accounting so all mutation points share one invariant.
 */
export class GroupRelayGate {
    private readonly states = new Map<string, GroupRelayState>();

    private ensure(groupId: string): GroupRelayState {
        let state = this.states.get(groupId);
        if (!state) {
            state = { awaitingUserInput: false, epoch: 0, waveRelayTurns: 0 };
            this.states.set(groupId, state);
        }
        return state;
    }

    epoch(groupId: string): number {
        return this.states.get(groupId)?.epoch ?? 0;
    }

    isLatched(groupId: string): boolean {
        return this.states.get(groupId)?.awaitingUserInput ?? false;
    }

    isBotRelayStale(groupId: string, scheduledEpoch: number): boolean {
        const state = this.states.get(groupId);
        if (!state) return scheduledEpoch !== 0;
        return state.awaitingUserInput || state.epoch !== scheduledEpoch;
    }

    /** Human message supersedes queued bot-to-bot relays and starts a fresh wave. */
    onUserMessage(groupId: string): void {
        const state = this.ensure(groupId);
        state.awaitingUserInput = false;
        state.epoch += 1;
        state.waveRelayTurns = 0;
    }

    /** Updating `autoRelayPaused` either invalidates queued relays or clears any latch. */
    onPauseChanged(groupId: string, paused: boolean): void {
        const state = this.ensure(groupId);
        if (paused) {
            state.epoch += 1;
        } else {
            state.awaitingUserInput = false;
            state.waveRelayTurns = 0;
        }
    }

    /**
     * Latch the group on same-group relay limit/budget exhaustion and bump its
     * epoch so queued bot-to-bot wakeups exit immediately. Returns `true` only
     * on the first transition into latched state (so callers emit one notice).
     */
    latch(groupId: string): boolean {
        const state = this.ensure(groupId);
        const firstTime = !state.awaitingUserInput;
        state.awaitingUserInput = true;
        state.epoch += 1;
        return firstTime;
    }

    /** Record one durably persisted bot-to-bot relay hop in the current wave. */
    recordRelayTurn(groupId: string, expectedEpoch?: number): void {
        const state = this.ensure(groupId);
        if (expectedEpoch !== undefined && state.epoch !== expectedEpoch) return;
        state.waveRelayTurns += 1;
    }

    /** Evaluate whether a bot message may trigger follow-up wakeups or must truncate. */
    evaluate(input: {
        readonly group: BotGroupProfile;
        readonly memberCount: number;
        readonly hasRelayTargets: boolean;
        readonly effectiveDepth: number;
        readonly isCrossGroup?: boolean;
        readonly crossGroupHops?: number;
        readonly maxCrossGroupHops: number;
        readonly scheduledEpoch?: number;
    }): RelayGateEvaluation {
        const relayPaused = Boolean(input.group.autoRelayPaused);
        const state = this.states.get(input.group.id);
        const alreadyLatched = state?.awaitingUserInput ?? false;
        const epochSuperseded =
            input.scheduledEpoch !== undefined && (state?.epoch ?? 0) !== input.scheduledEpoch;

        if (relayPaused || epochSuperseded) {
            return {
                relayPaused,
                alreadyLatched,
                crossGroupTruncated: false,
                sameGroupTruncated: false,
                relayTruncated: false,
                shouldScheduleWakeups: false,
            };
        }

        if (!input.hasRelayTargets) {
            return {
                relayPaused: false,
                alreadyLatched,
                crossGroupTruncated: false,
                sameGroupTruncated: false,
                relayTruncated: false,
                shouldScheduleWakeups: false,
            };
        }

        // Cross-group hop exhaustion only drops this hop — it must never latch
        // the receiving group's own independent relay loop.
        const crossGroupTruncated =
            Boolean(input.isCrossGroup) && (input.crossGroupHops ?? 0) >= input.maxCrossGroupHops;

        const nextWaveRelays = (state?.waveRelayTurns ?? 0) + 1;
        const budget = waveRelayBudget(input.group, input.memberCount);
        const sameGroupTruncated =
            !crossGroupTruncated &&
            (alreadyLatched ||
                input.effectiveDepth >= input.group.relayLimit ||
                nextWaveRelays >= budget);

        const relayTruncated = crossGroupTruncated || sameGroupTruncated;
        return {
            relayPaused: false,
            alreadyLatched,
            crossGroupTruncated,
            sameGroupTruncated,
            relayTruncated,
            shouldScheduleWakeups: !relayTruncated && !alreadyLatched,
        };
    }

    delete(groupId: string): void {
        this.states.delete(groupId);
    }
}

export interface DraftDeltaCoalescer {
    push(delta: string): void;
    flush(): void;
    cancel(): void;
}

/**
 * Coalesces rapid `text_delta` tokens into bounded bursts.
 *
 * Emits the very first chunk immediately so speaking state appears with zero
 * latency, buffers subsequent tokens for `intervalMs`, and supports explicit
 * `flush()` on normal completion / tool transitions vs `cancel()` on abort.
 */
export function createDraftDeltaCoalescer(
    intervalMs: number,
    emit: (chunk: string) => void,
): DraftDeltaCoalescer {
    let pending = "";
    let emittedAny = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = (): void => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
        if (!pending) return;
        const chunk = pending;
        pending = "";
        emittedAny = true;
        emit(chunk);
    };

    const push = (delta: string): void => {
        if (!delta) return;
        pending += delta;
        if (!emittedAny) {
            flush();
            return;
        }
        if (!timer) {
            timer = setTimeout(flush, intervalMs);
            timer.unref();
        }
    };

    const cancel = (): void => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
        pending = "";
    };

    return { push, flush, cancel };
}
