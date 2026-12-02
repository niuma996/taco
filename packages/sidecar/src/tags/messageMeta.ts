/**
 * `message_meta` — the local time a user message was sent.
 *
 * The tag rides inside the message it describes, so the time stays true when
 * the message is read back days later. A relative phrase ("3 hours ago")
 * would rot in the transcript; an absolute one does not. "Now" comes from
 * `<env as_of>`, so the model can work out the distance itself.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { tagWrap } from "./xmlTag.ts";

export const MESSAGE_META_TAG = "message_meta";

interface InboundMessageMetaContext {
    readonly workspace: string;
    readonly sessionId: string;
    readonly sender?: string;
    readonly sentAt?: number;
}

const inboundMetaStore = new AsyncLocalStorage<InboundMessageMetaContext>();

/**
 * Host-only provenance (`sender` / `sentAt`) for an inbound or queued turn.
 * Deliberately not a wire field on `PromptParams` so desktop turns into an IM
 * session never forge it, while queued Work entries preserve their `enqueuedAt`
 * timestamp instead of stamping execution time.
 */
export function withInboundMessageMeta<T>(
    workspace: string,
    sessionId: string,
    meta: { readonly sender?: string; readonly sentAt?: number },
    run: () => Promise<T>,
): Promise<T> {
    const sender = meta.sender?.trim() || undefined;
    const sentAt =
        typeof meta.sentAt === "number" && Number.isFinite(meta.sentAt) ? meta.sentAt : undefined;
    if (!sender && sentAt === undefined) return run();
    return inboundMetaStore.run({ workspace, sessionId, sender, sentAt }, run);
}

/** Active inbound/queued message metadata for `(workspace, sessionId)`, if any. */
export function inboundMessageMeta(
    workspace: string,
    sessionId: string,
): { readonly sender?: string; readonly sentAt?: number } | undefined {
    const current = inboundMetaStore.getStore();
    if (!current) return undefined;
    return current.workspace === workspace && current.sessionId === sessionId
        ? { sender: current.sender, sentAt: current.sentAt }
        : undefined;
}

/** Convenience wrapper when only `sender` is supplied. */
export function withInboundSender<T>(
    workspace: string,
    sessionId: string,
    sender: string,
    run: () => Promise<T>,
): Promise<T> {
    return withInboundMessageMeta(workspace, sessionId, { sender }, run);
}

/** Active inbound IM sender id for `(workspace, sessionId)`, if any. */
export function inboundSender(workspace: string, sessionId: string): string | undefined {
    return inboundMessageMeta(workspace, sessionId)?.sender;
}

/** Local ISO-8601 with the UTC offset — unambiguous without a timezone table. */
export function localTimestamp(now: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    const offsetMinutes = -now.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const absolute = Math.abs(offsetMinutes);
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const clock = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    return `${day}T${clock}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

/** The tag for one message — attributes carry send time (and IM sender when present). */
export function buildMessageMetaTag(
    now: Date = new Date(),
    meta?: { readonly sender?: string },
): string {
    const sender = meta?.sender?.trim();
    return tagWrap(MESSAGE_META_TAG, "", {
        sent_at: localTimestamp(now),
        ...(sender ? { sender } : {}),
    });
}
