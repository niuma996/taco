/**
 * External store for high-frequency bot group streaming drafts (`draftDelta`).
 *
 * Isolates token-by-token text mutations out of `App.tsx` / `useBotCluster`
 * React state so only the active group's draft bubble list re-renders during
 * streaming — at most once per `FLUSH_INTERVAL_MS` — while `<App>`, the
 * sidebar, and all historical `GroupMessageRow`s perform zero re-renders.
 */

const EMPTY_DRAFTS: Readonly<Record<string, string>> = Object.freeze({});
const DEFAULT_FLUSH_INTERVAL_MS = 80;

export class BotGroupDraftStore {
    private readonly draftsByGroup = new Map<string, Record<string, string>>();
    private readonly snapshotsByGroup = new Map<string, Readonly<Record<string, string>>>();
    private readonly listenersByGroup = new Map<string, Set<() => void>>();
    private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(private readonly flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS) {}

    subscribe = (groupId: string, listener: () => void): (() => void) => {
        let set = this.listenersByGroup.get(groupId);
        if (!set) {
            set = new Set();
            this.listenersByGroup.set(groupId, set);
        }
        set.add(listener);
        return () => {
            set?.delete(listener);
            if (set && set.size === 0) {
                this.listenersByGroup.delete(groupId);
            }
        };
    };

    getSnapshot = (groupId: string): Readonly<Record<string, string>> => {
        return this.snapshotsByGroup.get(groupId) ?? EMPTY_DRAFTS;
    };

    appendDelta(groupId: string, botId: string, delta: string): void {
        if (!delta) return;
        let groupDrafts = this.draftsByGroup.get(groupId);
        if (!groupDrafts) {
            groupDrafts = {};
            this.draftsByGroup.set(groupId, groupDrafts);
        }
        const hadText = Boolean(groupDrafts[botId]);
        groupDrafts[botId] = `${groupDrafts[botId] ?? ""}${delta}`;
        // Flush the very first chunk immediately so the draft bubble appears
        // with zero delay, then coalesce subsequent tokens.
        if (!hadText) {
            this.flushGroup(groupId);
            return;
        }
        if (this.pendingTimers.has(groupId)) return;
        const timer = setTimeout(() => {
            this.pendingTimers.delete(groupId);
            this.flushGroup(groupId);
        }, this.flushIntervalMs);
        this.pendingTimers.set(groupId, timer);
    }

    clearBot(groupId: string, botId: string): void {
        const groupDrafts = this.draftsByGroup.get(groupId);
        if (!groupDrafts || !(botId in groupDrafts)) return;
        delete groupDrafts[botId];
        if (Object.keys(groupDrafts).length === 0) {
            this.draftsByGroup.delete(groupId);
        }
        this.flushGroup(groupId);
    }

    clearGroup(groupId: string): void {
        const timer = this.pendingTimers.get(groupId);
        if (timer) {
            clearTimeout(timer);
            this.pendingTimers.delete(groupId);
        }
        const hadData = this.draftsByGroup.delete(groupId);
        const hadSnapshot = this.snapshotsByGroup.delete(groupId);
        if (hadData || hadSnapshot) {
            this.notify(groupId);
        }
    }

    reset(): void {
        for (const timer of this.pendingTimers.values()) {
            clearTimeout(timer);
        }
        this.pendingTimers.clear();
        const affected = new Set([...this.draftsByGroup.keys(), ...this.snapshotsByGroup.keys()]);
        this.draftsByGroup.clear();
        this.snapshotsByGroup.clear();
        for (const groupId of affected) {
            this.notify(groupId);
        }
    }

    private flushGroup(groupId: string): void {
        const timer = this.pendingTimers.get(groupId);
        if (timer) {
            clearTimeout(timer);
            this.pendingTimers.delete(groupId);
        }
        const groupDrafts = this.draftsByGroup.get(groupId);
        if (!groupDrafts || Object.keys(groupDrafts).length === 0) {
            if (!this.snapshotsByGroup.has(groupId)) return;
            this.snapshotsByGroup.delete(groupId);
        } else {
            this.snapshotsByGroup.set(groupId, { ...groupDrafts });
        }
        this.notify(groupId);
    }

    private notify(groupId: string): void {
        const listeners = this.listenersByGroup.get(groupId);
        if (!listeners) return;
        for (const listener of listeners) listener();
    }
}
