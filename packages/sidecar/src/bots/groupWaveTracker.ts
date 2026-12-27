/**
 * Tracks external caller-initiated bot group discussion waves (`caller:<uuid>`)
 * until all scheduled ambient-router, member-turn, and relay tasks settle.
 */

import type { BotGroupMessage, SessionId, WorkspaceId } from "@taco-ai/protocol";

const DEFAULT_WAVE_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_WAVE_MAX_ENTRIES = 200;

export interface GroupWaveTrackerOptions {
    readonly ttlMs?: number;
    readonly maxEntries?: number;
    readonly now?: () => number;
}

export interface ExternalGroupWaveReply {
    readonly msgId: string;
    readonly botId: string;
    readonly botName: string;
    readonly botHandle?: string;
    readonly content: string;
}

export interface ExternalGroupWaveSettlement {
    readonly causalTag: string;
    readonly groupId: string;
    readonly groupName: string;
    readonly sourceWorkspace: WorkspaceId;
    readonly sourceSessionId: SessionId;
    readonly triggerMsgId: string;
    readonly replies: readonly ExternalGroupWaveReply[];
    readonly relayTruncated: boolean;
    readonly aborted: boolean;
    readonly abortedBotIds?: readonly string[];
}

interface ActiveWave {
    readonly causalTag: string;
    readonly groupId: string;
    readonly groupName: string;
    readonly sourceWorkspace: WorkspaceId;
    readonly sourceSessionId: SessionId;
    readonly triggerMsgId: string;
    readonly createdAt: number;
    readonly targetBotIds: Set<string>;
    readonly abortedBotIds: Set<string>;
    pendingTasks: number;
    replies: ExternalGroupWaveReply[];
    relayTruncated: boolean;
    wholeGroupAborted: boolean;
    settled: boolean;
}

export class GroupWaveTracker {
    private readonly waves = new Map<string, ActiveWave>();
    private readonly ttlMs: number;
    private readonly maxEntries: number;
    private readonly now: () => number;

    constructor(options: GroupWaveTrackerOptions = {}) {
        this.ttlMs = options.ttlMs ?? DEFAULT_WAVE_TTL_MS;
        this.maxEntries = options.maxEntries ?? DEFAULT_WAVE_MAX_ENTRIES;
        this.now = options.now ?? (() => Date.now());
    }

    /**
     * Register a new wave and prune stale/excess entries.
     * In-flight waves (`pendingTasks > 0`) are never silently dropped: if
     * capacity forces eviction of an active wave, it is finalized with
     * `aborted: true` and returned so the caller still receives a settlement.
     */
    start(entry: {
        readonly causalTag: string;
        readonly groupId: string;
        readonly groupName: string;
        readonly sourceWorkspace: WorkspaceId;
        readonly sourceSessionId: SessionId;
        readonly triggerMsgId: string;
    }): ExternalGroupWaveSettlement[] {
        const now = this.now();
        const cutoff = now - this.ttlMs;
        const evicted: ExternalGroupWaveSettlement[] = [];
        for (const [tag, wave] of this.waves) {
            if (wave.createdAt < cutoff && wave.pendingTasks === 0) {
                this.waves.delete(tag);
            }
        }
        while (this.waves.size >= this.maxEntries) {
            let idleOldest: string | undefined;
            for (const [tag, wave] of this.waves) {
                if (wave.pendingTasks === 0) {
                    idleOldest = tag;
                    break;
                }
            }
            if (idleOldest !== undefined) {
                this.waves.delete(idleOldest);
                continue;
            }
            const oldest = this.waves.values().next().value;
            if (!oldest) break;
            oldest.wholeGroupAborted = true;
            evicted.push(this.finalize(oldest));
        }
        this.waves.set(entry.causalTag, {
            ...entry,
            createdAt: now,
            targetBotIds: new Set(),
            abortedBotIds: new Set(),
            pendingTasks: 0,
            replies: [],
            relayTruncated: false,
            wholeGroupAborted: false,
            settled: false,
        });
        return evicted;
    }

    recordTargetMember(causalTag: string | undefined, botId: string): void {
        if (!causalTag) return;
        const wave = this.waves.get(causalTag);
        if (!wave || wave.settled) return;
        wave.targetBotIds.add(botId);
    }

    beginTask(causalTag?: string): void {
        if (!causalTag) return;
        const wave = this.waves.get(causalTag);
        if (!wave || wave.settled) return;
        wave.pendingTasks++;
    }

    endTask(causalTag?: string): ExternalGroupWaveSettlement | undefined {
        if (!causalTag) return undefined;
        const wave = this.waves.get(causalTag);
        if (!wave || wave.settled) return undefined;
        wave.pendingTasks = Math.max(0, wave.pendingTasks - 1);
        if (wave.pendingTasks > 0) return undefined;
        return this.finalize(wave);
    }

    recordReply(causalTag: string | undefined, message: BotGroupMessage): void {
        if (!causalTag || message.sender.kind !== "bot") return;
        const wave = this.waves.get(causalTag);
        if (!wave || wave.settled) return;
        wave.replies.push({
            msgId: message.msgId,
            botId: message.sender.id,
            botName: message.sender.name,
            ...(message.sender.handle ? { botHandle: message.sender.handle } : {}),
            content: message.content,
        });
    }

    markRelayTruncated(causalTag?: string): void {
        if (!causalTag) return;
        const wave = this.waves.get(causalTag);
        if (!wave || wave.settled) return;
        wave.relayTruncated = true;
    }

    /** Mark all active waves for `groupId` as whole-group aborted. */
    markAbortedForGroup(groupId: string): ExternalGroupWaveSettlement[] {
        const immediate: ExternalGroupWaveSettlement[] = [];
        for (const wave of this.waves.values()) {
            if (wave.groupId !== groupId || wave.settled) continue;
            wave.wholeGroupAborted = true;
            if (wave.pendingTasks === 0) {
                immediate.push(this.finalize(wave));
            }
        }
        return immediate;
    }

    /** Mark `botId` as aborted only on active waves that actually targeted `botId`. */
    markMemberAborted(groupId: string, botId: string): ExternalGroupWaveSettlement[] {
        const immediate: ExternalGroupWaveSettlement[] = [];
        for (const wave of this.waves.values()) {
            if (wave.groupId !== groupId || wave.settled) continue;
            if (!wave.targetBotIds.has(botId)) continue;
            wave.abortedBotIds.add(botId);
            if (wave.pendingTasks === 0) {
                immediate.push(this.finalize(wave));
            }
        }
        return immediate;
    }

    clear(): void {
        this.waves.clear();
    }

    private finalize(wave: ActiveWave): ExternalGroupWaveSettlement {
        wave.settled = true;
        this.waves.delete(wave.causalTag);
        const allTargetsAborted =
            wave.targetBotIds.size > 0 &&
            [...wave.targetBotIds].every((id) => wave.abortedBotIds.has(id));
        const aborted = wave.wholeGroupAborted || (wave.replies.length === 0 && allTargetsAborted);
        return {
            causalTag: wave.causalTag,
            groupId: wave.groupId,
            groupName: wave.groupName,
            sourceWorkspace: wave.sourceWorkspace,
            sourceSessionId: wave.sourceSessionId,
            triggerMsgId: wave.triggerMsgId,
            replies: [...wave.replies],
            relayTruncated: wave.relayTruncated,
            aborted,
            ...(wave.abortedBotIds.size > 0 ? { abortedBotIds: [...wave.abortedBotIds] } : {}),
        };
    }
}
