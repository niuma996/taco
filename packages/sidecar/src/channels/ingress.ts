import { extname } from "node:path";
import {
    ATTACHMENT_MAX_BYTES,
    ATTACHMENT_MAX_COUNT,
    asSessionId,
    asWorkspaceId,
    createRpcRequest,
    ErrorCodes,
    type PromptParams,
    RPC,
    type SteerResult,
} from "@taco-ai/protocol";
import { withArtifactOrigin } from "../artifacts/artifactOrigin.ts";
import { withInboundSender } from "../tags/messageMeta.ts";
import { stageFromData } from "../attachments/attachmentStore.ts";
import { extensionForMime, isModelImageMime, sniffImageMime } from "../attachments/mimeType.ts";
import type { InboxStore } from "../inbox/inboxStore.ts";
import type { InboxBatch } from "../inbox/inboxTypes.ts";
import type { ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import { resolveQuoteMedia, type StagedQuoteFile } from "../tags/imQuotes.ts";
import type { ConversationRouter } from "./conversationRouter.ts";
import { combineInbound, InboxIngress } from "./inboxIngress.ts";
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
    private readonly durableIngress?: InboxIngress;
    constructor(
        readonly channelId: string,
        private readonly hook: ServerRpcSurface,
        private readonly router: ConversationRouter,
        private readonly store: ChannelConfigStore,
        readonly logger: Logger,
        inbox?: InboxStore,
        binding?: () => string | undefined,
        submitInbound?: (
            message: ChannelInboundMessage,
            target: { workspace: string; sessionId: string },
            batch: InboxBatch,
        ) => Promise<{ sessionId: string; failed?: boolean }>,
    ) {
        if (inbox)
            this.durableIngress = new InboxIngress(
                channelId,
                inbox,
                () => binding?.() ?? store.getDeliveryBinding?.(),
                (message) =>
                    router.route(hook, channelId, message.peerId, message.chatId, undefined, {
                        recordActivity: submitInbound === undefined,
                        chatType: message.chatType,
                    }),
                submitInbound ?? ((message) => this.submitLegacy(message, true)),
                submitInbound !== undefined,
            );
    }

    get config(): ChannelConfigStore {
        return this.store;
    }

    get ingress(): ChannelIngress {
        return (
            this.durableIngress ?? {
                submit: (message) => this.submitLegacy(message),
                submitBatch: (messages) => this.submitLegacy(combineInbound(messages)),
            }
        );
    }

    private async submitLegacy(
        msg: ChannelInboundMessage,
        trusted = false,
    ): Promise<{ sessionId: string; failed?: boolean }> {
        // route() derives the sessionId from the (channelId, peerId, chatId)
        // triple and returns it. Reusing the same triple across messages
        // routes to the same session; the router persists the choice in
        // routing.json so the peer+chat conversation has a stable UUID
        // across restarts. Passing a caller-supplied sessionId here would
        // race with that derivation and leak per-message ids into
        // routing.json, so we deliberately do not.
        const { workspace, sessionId } = await this.router.route(
            this.hook,
            msg.channelId,
            msg.peerId,
            msg.chatId,
            undefined,
            { chatType: msg.chatType },
        );

        // route() already created the empty session; here we separately deliver
        // the real text prompt — two steps rather than session.create with an
        // initialPrompt — so that route() can return a stable sessionId first
        // and then this dispatches the actual message. platformMessageId is
        // used as the RPC id for idempotency.
        // platformMessageId doubles as both RPC id and commandId:
        // id is used for frame-level response / tracing, commandId for sidecar command idempotency dedup.
        const id = msg.platformMessageId;
        const staged = await stageMedia(msg.media, workspace);
        // A refusal is otherwise invisible: the prompt names only the
        // attachments that arrived, and the sender is never told a
        // file was lost. The note in the prompt and this log say so.
        if (staged.refused > 0) {
            this.logger.warn(
                `media not staged (${msg.platformMessageId}): ${staged.refused} file(s)`,
            );
        }
        const params: PromptParams = {
            workspace: asWorkspaceId(workspace),
            sessionId: asSessionId(sessionId),
            text: withUndeliveredNote(msg.text, staged),
            // Media travels as attachments only. The composer inlines
            // an image when the model can see one and names the file
            // in the hidden tag either way — inlining here as well
            // would send the model the same picture twice.
            attachments: staged.ids,
        };
        const dispatch = async () =>
            withInboundSender(workspace, sessionId, msg.peerId, async () =>
                this.hook.dispatchRpc?.(createRpcRequest(id, RPC.sessionPrompt, params, id)),
            );
        const res =
            trusted && msg.bindingId
                ? await withArtifactOrigin(
                      {
                          workspace,
                          sessionId,
                          target: {
                              channelId: msg.channelId,
                              peerId: msg.peerId,
                              chatId: msg.chatId,
                              bindingId: msg.bindingId,
                          },
                      },
                      dispatch,
                  )
                : await dispatch();
        // Without this the failure is invisible: submit() still returns a
        // sessionId and the peer simply never receives a reply.
        let failed = res?.ok === false;
        if (res?.ok === false) {
            if (res.error.code === ErrorCodes.SessionBusy) {
                failed = !(await this.deliverAsFollowUp(id, params, sessionId));
            } else {
                this.logger
                    .child({ sid: sessionId })
                    .warn(`prompt rejected: ${res.error.code} ${res.error.message}`);
            }
        }

        return failed ? { sessionId, failed: true } : { sessionId };
    }

    /**
     * Deliver a message as a follow-up after session.prompt rejected with
     * session_busy (a run is already in flight for this conversation).
     *
     * followUp rather than steer: a peer sending a second message while the
     * agent works is asking for it to be handled next, not for the current work
     * to be abandoned. steer would land at the next tool-batch checkpoint and
     * redirect a run that is midway through something the peer already asked
     * for — and a burst of chat messages would redirect it repeatedly.
     *
     * If the run ended between the rejection and the enqueue (mode "idle"),
     * retry the prompt once so the message is not left sitting in the inbox
     * unconsumed. Each attempt gets a fresh commandId: the dedup cache still
     * holds the original commandId's outcome and would replay the busy
     * rejection.
     */
    private async deliverAsFollowUp(
        id: string,
        params: PromptParams,
        sessionId: string,
    ): Promise<boolean> {
        const log = this.logger.child({ sid: sessionId });
        const queued = await this.hook.dispatchRpc?.(
            createRpcRequest(`${id}:followUp`, RPC.sessionFollowUp, params, `${id}:followUp`),
        );
        if (queued?.ok === false) {
            log.warn(`followUp fallback rejected: ${queued.error.code} ${queued.error.message}`);
            return false;
        }
        if ((queued?.result as SteerResult | undefined)?.mode !== "idle") return true;
        const retry = await this.hook.dispatchRpc?.(
            createRpcRequest(`${id}:retry`, RPC.sessionPrompt, params, `${id}:retry`),
        );
        if (retry?.ok === false) {
            log.warn(
                `prompt retry after idle followUp rejected: ${retry.error.code} ${retry.error.message}`,
            );
        }
        return retry?.ok !== false;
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
