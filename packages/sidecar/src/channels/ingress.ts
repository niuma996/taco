import { extname } from "node:path";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from "@taco-ai/protocol";
import { stageFromData } from "../attachments/attachmentStore.ts";
import { extensionForMime, isModelImageMime, sniffImageMime } from "../attachments/mimeType.ts";
import type { InboxStore } from "../inbox/inboxStore.ts";
import type { InboxBatch } from "../inbox/inboxTypes.ts";
import type { ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import { resolveQuoteMedia, type StagedQuoteFile } from "../tags/imQuotes.ts";
import type { ConversationRouter } from "./conversationRouter.ts";
import { InboxIngress } from "./inboxIngress.ts";
import type {
    ChannelConfigStore,
    ChannelContext,
    ChannelInboundMessage,
    ChannelIngress,
    ChannelMediaRef,
    Logger,
} from "./types.ts";

/** DefaultChannelContext holds no concrete SidecarServer reference (avoids channels
 *  layer reverse-depending on server layer), instead injecting the narrow ServerRpcSurface
 *  interface and ConversationRouter. */
export class DefaultChannelContext implements ChannelContext {
    private readonly durableIngress: InboxIngress;
    constructor(
        readonly channelId: string,
        hook: ServerRpcSurface,
        router: ConversationRouter,
        private readonly store: ChannelConfigStore,
        readonly logger: Logger,
        inbox: InboxStore,
        binding: () => string | undefined,
        submitInbound: (
            message: ChannelInboundMessage,
            target: { workspace: string; sessionId: string },
            batch: InboxBatch,
        ) => Promise<{ sessionId: string; failed?: boolean }>,
        resolveRoute?: (
            message: ChannelInboundMessage,
        ) =>
            | Promise<{ workspace: string; sessionId: string } | undefined>
            | { workspace: string; sessionId: string }
            | undefined,
    ) {
        this.durableIngress = new InboxIngress(
            channelId,
            inbox,
            () => binding() ?? store.getDeliveryBinding?.(),
            async (message) =>
                (await resolveRoute?.(message)) ??
                router.route(hook, channelId, message.peerId, message.chatId, undefined, {
                    // The durable path re-routes once the work item is admitted,
                    // and that pass is the one that records the activity.
                    recordActivity: false,
                    chatType: message.chatType,
                }),
            submitInbound,
            true,
        );
    }

    get config(): ChannelConfigStore {
        return this.store;
    }

    get ingress(): ChannelIngress {
        return this.durableIngress;
    }
}

/** What staging produced, and how much of the message it could not deliver. */
interface StagedMedia {
    /** Ids the prompt names; absent when nothing was staged. */
    readonly ids: string[] | undefined;
    /** Files the sidecar would not take, so the caller can say so. */
    readonly refused: number;
    readonly quoteFiles: ReadonlyMap<string, StagedQuoteFile | undefined>;
}

/**
 * Stage the message's media so the prompt can name it.
 *
 * A channel cannot hand the sidecar a path: it holds the bytes, not a place
 * on this filesystem. Staging turns them into the ids a prompt names, and the
 * file lands in the session's attachment directory the same way a desktop
 * attachment does — one pipeline, one cleanup path.
 *
 * The workspace id namespaces staging, so it must be the one the prompt will
 * be composed under. A media file that cannot be staged is counted, not
 * thrown: the sender's text still arrives, and the caller reports the loss.
 */
export async function stageMedia(
    media: readonly ChannelMediaRef[] | undefined,
    workspaceId: string,
): Promise<StagedMedia> {
    const quoteFiles = new Map<string, StagedQuoteFile | undefined>();
    if (!media || media.length === 0) return { ids: undefined, refused: 0, quoteFiles };
    const ids: string[] = [];
    let refused = 0;
    // Preserve the sender’s own attachments first when a merged batch exceeds the limit.
    for (const m of [...media.filter((m) => !m.quoteKey), ...media.filter((m) => m.quoteKey)]) {
        if (m.quoteKey) quoteFiles.set(m.quoteKey, undefined);
        // A URL or platform file id is not bytes: staging would have to fetch
        // what the channel only referenced, which this layer cannot do.
        if (m.source.kind !== "base64" || ids.length >= ATTACHMENT_MAX_COUNT) {
            // Quoted files degrade locally on their quote descriptor without polluting author text.
            if (!m.quoteKey) refused++;
            continue;
        }
        try {
            const staged = await stageFromData(
                workspaceId,
                stagedName(m),
                m.source.data,
                m.source.mimeType,
                // A downloaded channel file is a file, not a paste: it gets
                // the desktop file ceiling rather than the paste one.
                ATTACHMENT_MAX_BYTES,
            );
            ids.push(staged.id);
            if (m.quoteKey) quoteFiles.set(m.quoteKey, { name: staged.name, index: ids.length });
        } catch {
            if (!m.quoteKey) refused++;
        }
    }
    return { ids: ids.length > 0 ? ids : undefined, refused, quoteFiles };
}

/**
 * The prompt text, with a note when some files did not arrive.
 *
 * A media-only message has no words of its own, so without the note the
 * prompt is empty — nothing to answer, and no signal that a file was lost. A
 * caption is the sender's words and stays. The note is appended either way,
 * because a partial delivery is invisible from the caption: the attachment
 * list names what arrived, never what did not.
 */
export function withUndeliveredNote(text: string, staged: StagedMedia): string {
    text = resolveQuoteMedia(text, staged.quoteFiles);
    if (staged.refused === 0) return text;
    const note = `[${staged.refused} attachment(s) could not be delivered — too large, an unsupported format, or too many.]`;
    return text.trim() === "" ? note : `${text}\n\n${note}`;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];

/**
 * The name the model reads.
 *
 * Channels send `image` / `file` with no extension, and the declared mime is
 * a guess from that same name. The extension comes from the bytes. A name
 * that already has one is kept.
 */
function stagedName(m: ChannelMediaRef): string {
    const given = m.name?.trim();
    const base = given && given.length > 0 ? given : mediaName(m);
    if (extname(base).length > 1) return base;
    const ext = sniffedExtension(m);
    return ext ? `${base}${ext}` : base;
}

/** The name a staged file carries when the channel sent none. */
function mediaName(m: ChannelMediaRef): string {
    const mime = m.source.kind === "base64" ? m.source.mimeType : "";
    const ext = extensionForMime(mime) ?? "";
    return isModelImageMime(mime) ? `image${ext}` : `file${ext}`;
}

function sniffedExtension(m: ChannelMediaRef): string | undefined {
    if (m.source.kind !== "base64") return undefined;
    const fromBytes = extensionFromBytes(decodeBase64Prefix(m.source.data));
    return fromBytes ?? extensionForMime(m.source.mimeType);
}

/** A short prefix is enough to sniff; the whole file is not decoded here. */
function decodeBase64Prefix(data: string): Buffer | undefined {
    const stripped = data.replace(/\s+/g, "").slice(0, 64);
    if (stripped.length < 4) return undefined;
    return Buffer.from(stripped, "base64");
}

function extensionFromBytes(head: Buffer | undefined): string | undefined {
    if (!head) return undefined;
    const sniffed = sniffImageMime(head);
    if (sniffed) return extensionForMime(sniffed);
    if (PDF_MAGIC.every((byte, index) => head[index] === byte)) return ".pdf";
    return undefined;
}
