import type { ChannelConfigStore, Logger } from "../contract.ts";

const QUOTE_INDEX_KEY = "wechatQuoteIndex";
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_PER_CHAT = 200;
const MAX_ENTRIES = 2000;
const QUOTE_FALLBACK_WINDOW_MS = 10_000;

interface StoredEntry {
    bindingId: string;
    chatId: string;
    messageId?: string;
    createTimeMs: number;
    observedAt: number;
    text: string;
}

interface Snapshot {
    version: 1;
    entries: StoredEntry[];
}

export interface RecentMessageInput {
    messageId?: string | number;
    createTimeMs: number;
    text: string;
}

export interface RecentMessageLookup {
    text?: string;
    source?: "id" | "timestamp";
    candidates: number;
}

function normalizeId(value: unknown): string | undefined {
    if (typeof value !== "string" && typeof value !== "number") return undefined;
    const id = String(value).trim();
    return id && id !== "0" ? id : undefined;
}

function parseSnapshot(value: unknown): StoredEntry[] {
    if (!value || typeof value !== "object") return [];
    const snapshot = value as Partial<Snapshot>;
    if (snapshot.version !== 1 || !Array.isArray(snapshot.entries)) return [];
    return snapshot.entries.flatMap((entry): StoredEntry[] => {
        if (!entry || typeof entry !== "object") return [];
        const candidate = entry as Partial<StoredEntry>;
        if (
            typeof candidate.bindingId !== "string" ||
            !candidate.bindingId ||
            typeof candidate.chatId !== "string" ||
            !candidate.chatId ||
            typeof candidate.text !== "string" ||
            !candidate.text.trim() ||
            typeof candidate.createTimeMs !== "number" ||
            !Number.isFinite(candidate.createTimeMs) ||
            candidate.createTimeMs <= 0 ||
            typeof candidate.observedAt !== "number" ||
            !Number.isFinite(candidate.observedAt) ||
            candidate.observedAt <= 0
        ) {
            return [];
        }
        return [
            {
                bindingId: candidate.bindingId,
                chatId: candidate.chatId,
                messageId: normalizeId(candidate.messageId),
                createTimeMs: candidate.createTimeMs,
                observedAt: candidate.observedAt,
                text: candidate.text.trim(),
            },
        ];
    });
}

function appendEntry(entries: readonly StoredEntry[], entry: StoredEntry): StoredEntry[] {
    const duplicate = (candidate: StoredEntry): boolean => {
        if (candidate.bindingId !== entry.bindingId || candidate.chatId !== entry.chatId) {
            return false;
        }
        if (entry.messageId) return candidate.messageId === entry.messageId;
        return (
            !candidate.messageId &&
            candidate.createTimeMs === entry.createTimeMs &&
            candidate.text === entry.text
        );
    };
    return [...entries.filter((candidate) => !duplicate(candidate)), entry];
}

function boundedEntries(entries: readonly StoredEntry[], now: number): StoredEntry[] {
    const counts = new Map<string, number>();
    const kept: StoredEntry[] = [];
    for (let i = entries.length - 1; i >= 0 && kept.length < MAX_ENTRIES; i--) {
        const entry = entries[i];
        if (!entry || now - entry.observedAt > RETENTION_MS) continue;
        const key = `${entry.bindingId}\0${entry.chatId}`;
        const count = counts.get(key) ?? 0;
        if (count >= MAX_PER_CHAT) continue;
        counts.set(key, count + 1);
        kept.push(entry);
    }
    return kept.reverse();
}

/** Durable per-binding text index for ID-only WeChat quote shells. */
export class RecentWeChatMessages {
    private entries: StoredEntry[];
    private writes: Promise<void> = Promise.resolve();

    constructor(
        private readonly config: ChannelConfigStore,
        private readonly log: Logger,
        private readonly now: () => number = Date.now,
    ) {
        this.entries = boundedEntries(parseSnapshot(config.get(QUOTE_INDEX_KEY)), now());
    }

    lookup(
        bindingId: string | undefined,
        chatId: string,
        messageIds: readonly string[],
        createTimeMs?: number,
    ): RecentMessageLookup {
        if (!bindingId) return { candidates: 0 };
        this.entries = boundedEntries(this.entries, this.now());
        const scoped = this.entries.filter(
            (entry) => entry.bindingId === bindingId && entry.chatId === chatId,
        );
        const ids = messageIds.flatMap((id) => {
            const normalized = normalizeId(id);
            return normalized ? [normalized] : [];
        });
        if (ids.length > 0) {
            const matches = scoped.filter(
                (entry) => entry.messageId !== undefined && ids.includes(entry.messageId),
            );
            return matches.length === 1
                ? { text: matches[0]?.text, source: "id", candidates: 1 }
                : { candidates: matches.length };
        }
        if (
            typeof createTimeMs !== "number" ||
            !Number.isFinite(createTimeMs) ||
            createTimeMs <= 0
        ) {
            return { candidates: 0 };
        }
        const matches = scoped.filter(
            (entry) => Math.abs(entry.createTimeMs - createTimeMs) <= QUOTE_FALLBACK_WINDOW_MS,
        );
        return matches.length === 1
            ? { text: matches[0]?.text, source: "timestamp", candidates: 1 }
            : { candidates: matches.length };
    }

    remember(
        bindingId: string | undefined,
        chatId: string,
        input: RecentMessageInput,
        signal?: AbortSignal,
    ): Promise<void> {
        const text = input.text.trim();
        if (!bindingId || !chatId || !text || signal?.aborted) return Promise.resolve();
        const operation = this.writes.then(async () => {
            if (signal?.aborted) return;
            const observedAt = this.now();
            this.entries = boundedEntries(
                appendEntry(this.entries, {
                    bindingId,
                    chatId,
                    messageId: normalizeId(input.messageId),
                    createTimeMs:
                        Number.isFinite(input.createTimeMs) && input.createTimeMs > 0
                            ? input.createTimeMs
                            : observedAt,
                    observedAt,
                    text,
                }),
                observedAt,
            );
            if (signal?.aborted) return;
            try {
                const snapshot: Snapshot = { version: 1, entries: this.entries };
                await this.config.set(QUOTE_INDEX_KEY, snapshot);
            } catch {
                // Keep the in-memory entry for the next snapshot; persistence
                // failure must not drop inbound text or fail a completed send.
                this.log.warn("wechat quote index persistence failed");
            }
        });
        this.writes = operation;
        return operation;
    }

    drain(): Promise<void> {
        return this.writes;
    }

    clear(): void {
        this.entries = [];
    }
}
