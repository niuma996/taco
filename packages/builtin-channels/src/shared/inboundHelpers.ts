/**
 * Shared inbound preparation, chat-target normalization, batcher wiring, and
 * base64 media reference helpers for built-in channels (WeChat, WeCom).
 */

import type { ChannelContext, ChannelMediaRef, ChannelQuoteHost, Logger } from "../contract.ts";
import {
    DEFAULT_MERGE_MAX_WAIT_MS,
    DEFAULT_MERGE_WINDOW_MS,
    InboundBatcher,
    type PreparedInbound,
    submitPreparedBatch,
} from "./inboundBatcher.ts";

/**
 * Normalizes a platform chat target.
 *
 * Platforms send `""` (not `undefined`) for 1:1 chats; falling back to `peerId`
 * ensures workspace keys (`parseImCwd` / `makeImCwd`) always carry a non-empty
 * chat segment.
 */
export function normalizeChatTarget(
    peerId: string,
    chatId?: string,
    chatType?: "single" | "group",
): { chatId: string; chatType: "single" | "group" } {
    const resolvedChatId = chatId?.trim() || peerId;
    return {
        chatId: resolvedChatId,
        chatType: chatType ?? (resolvedChatId !== peerId ? "group" : "single"),
    };
}

/**
 * Batch key for one sender inside one chat: two peers writing in a group are
 * separate turns, not one.
 */
export function inboundBatchKey(peerId: string, chatId?: string): string {
    return `${peerId}\u0000${chatId?.trim() || peerId}`;
}

interface PreparedBatcherOptions {
    readonly ctx: ChannelContext;
    readonly log?: Logger;
    readonly quietMs?: number;
    readonly maxWaitMs?: number;
    /** Optional guard to drop flushes after the owning client is superseded. */
    readonly isActive?: () => boolean;
}

/**
 * Builds an `InboundBatcher` that filters dropped (`undefined`) downloads and
 * submits the surviving messages as a single prompt batch.
 */
export function createPreparedInboundBatcher(
    opts: PreparedBatcherOptions,
): InboundBatcher<PreparedInbound | undefined> {
    const log = opts.log ?? opts.ctx.logger;
    return new InboundBatcher<PreparedInbound | undefined>({
        quietMs: opts.quietMs ?? DEFAULT_MERGE_WINDOW_MS,
        maxWaitMs: opts.maxWaitMs ?? DEFAULT_MERGE_MAX_WAIT_MS,
        flush: (_key, items) => {
            if (opts.isActive && !opts.isActive()) return;
            // A dropped message (failed download) leaves a hole, not text.
            const ready = items.filter((item): item is PreparedInbound => item !== undefined);
            if (ready.length > 0) void submitPreparedBatch(opts.ctx, log, ready);
        },
    });
}

interface RecoverPreparedOptions {
    readonly ctx: ChannelContext;
    readonly format: string;
    readonly isActive: () => boolean;
    readonly prepare: (data: unknown) => Promise<PreparedInbound | undefined>;
    readonly enqueue: (message: PreparedInbound) => void;
}

/** Replays persisted durable-ingress receipts that were interrupted before delivery. */
export function recoverPreparedInbound(opts: RecoverPreparedOptions): void {
    if (!opts.isActive()) return;
    void opts.ctx.ingress
        .recoverPrepared?.(opts.format, opts.prepare, (message) => {
            if (opts.isActive()) opts.enqueue({ ...message, media: message.media });
        })
        .catch(() => opts.ctx.logger.error("inbox recovery failed"));
}

/** Runs durable ingress preparation when available, otherwise runs `prepare` directly. */
export async function prepareWithIngress(
    ctx: ChannelContext,
    source: Parameters<NonNullable<ChannelContext["ingress"]["prepare"]>>[0],
    format: string,
    data: unknown,
    prepare: () => Promise<PreparedInbound | undefined>,
): Promise<PreparedInbound | undefined> {
    const message = ctx.ingress.prepare
        ? await ctx.ingress.prepare(source, { format, data }, prepare)
        : await prepare();
    return message ? { ...message, media: message.media } : undefined;
}

/** Builds a base64-encoded `ChannelMediaRef` with MIME inferred by the host. */
export function buildBase64MediaRef(
    host: ChannelQuoteHost,
    opts: {
        readonly kind: "image" | "file";
        readonly name: string;
        readonly buffer: Buffer;
        readonly quoteKey?: string;
    },
): ChannelMediaRef {
    return {
        kind: opts.kind,
        name: opts.name,
        ...(opts.quoteKey ? { quoteKey: opts.quoteKey } : {}),
        source: {
            kind: "base64",
            mimeType: host.mimeTypeFromName(opts.name),
            data: opts.buffer.toString("base64"),
        },
    };
}
