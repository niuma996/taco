/**
 * WeChat channel over the official iLink Bot API (`@wechatbot/wechatbot`).
 *
 * start() returns synchronously: ChannelRegistry.loadAndStart awaits it before
 * the hello frame is sent, so awaiting a QR scan here would hang sidecar
 * startup and the client could never connect. Login runs in the background —
 * with stored credentials it reconnects on its own; without them the channel
 * idles in `unbound` until channels.bind arrives.
 */

import type { ImRoute, ServerPush } from "@taco-ai/protocol";
import { PushMethods } from "@taco-ai/protocol";
import type {
    CDNMedia,
    MessageBuilder,
    MessageContentType,
    MessageItemType,
    QuotedMessage,
    UploadOptions,
    UploadResult,
    WireMessageItem,
} from "@wechatbot/wechatbot";
import {
    type Channel,
    type ChannelBindBrokerLike,
    type ChannelContext,
    type ChannelHandle,
    type ChannelMediaRef,
    type ChannelRouteResolver,
    type ChannelRuntimeHost,
    CREDENTIALS_KEY,
    type Logger,
    type OutboundFile,
    type SendFileResult,
    type SendOutboundResult,
} from "../contract.ts";
import { chunkText, extractReplyText, interruptNoticeText } from "../shared/channelReply.ts";
import {
    DEFAULT_MERGE_MAX_WAIT_MS,
    DEFAULT_MERGE_WINDOW_MS,
    InboundBatcher,
    type PreparedInbound,
    submitPreparedBatch,
} from "../shared/inboundBatcher.ts";
import { appendInboundQuotes, type InboundQuote } from "../shared/inboundQuotes.ts";
import { classifySendError } from "../shared/sendErrors.ts";
import { wechatChannelManifest } from "./manifest.ts";

/** iLink caps a text message well below this; chunking keeps a safety margin. */
const WECHAT_MAX_MESSAGE_LENGTH = wechatChannelManifest.capabilities.maxMessageLength;

export interface WeChatChannelOptions {
    broker: ChannelBindBrokerLike;
    /** Resolves the IM route triple for a session; wechat only needs the
     *  peerId (single-chat send), so it takes `.peerId`. */
    resolveRoute: ChannelRouteResolver;
    /** Narrow sidecar host services (MIME lookup, quote formatting, SDK loader, version). */
    host: ChannelRuntimeHost;
    /** Injectable for tests; defaults to the real SDK client. */
    createBot?: (opts: WeChatBotFactoryOptions) => WeChatBotLike;
    /** Optional: returns the platform user IDs routed through this channel, so
     *  a workspace-dimensioned frame (no session) can broadcast to all peers.
     *  Receives the channelId so the resolver need not close over the context. */
    listPeers?: (channelId: string) => string[];
    /** Quiet window that closes a chat's inbound batch. Tests set 0. */
    mergeWindowMs?: number;
    /** Upper bound on how long a batch's first message waits for the window. */
    mergeMaxWaitMs?: number;
}

/** Whether the message carried anything the SDK can download. */
function hasMedia(msg: IncomingLike): boolean {
    return (
        (msg.images?.length ?? 0) > 0 ||
        (msg.files?.length ?? 0) > 0 ||
        (msg.voices?.length ?? 0) > 0 ||
        (msg.videos?.length ?? 0) > 0
    );
}

/**
 * The SDK's own text for a media item: a bracketed placeholder ("[image]"),
 * the media's CDN url, or its file name.
 *
 * The SDK joins the items of one message into a single text, so a media line
 * arrives beside the sender's caption — these lines are what the SDK derived
 * from the media, not something the sender wrote.
 */
const MEDIA_PLACEHOLDER = /^(?:\[[^\]]*\]|https?:\/\/\S*)$/;

/**
 * The sender's words on a media message, with the SDK's media lines removed.
 *
 * A message may carry a real caption; that is text the sender wrote and the
 * model should read. The placeholder, the media's url, or a file name says
 * nothing the attachment does not already say. `mediaNames` covers every
 * item in the message, not only the one the downloader picked: an item it
 * skipped would otherwise leave its name behind as if the sender typed it.
 */
function captionFor(text: string, mediaNames: readonly (string | undefined)[]): string {
    const names = new Set(mediaNames.filter((name): name is string => Boolean(name)));
    const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !MEDIA_PLACEHOLDER.test(line) && !names.has(line));
    return lines.join("\n");
}

/** File names the SDK derived for the message's file items, downloaded or not. */
function sdkFileNames(msg: IncomingLike): string[] {
    return (msg.files ?? []).flatMap((file) => {
        const name = (file as { fileName?: unknown }).fileName;
        return typeof name === "string" && name !== "" ? [name] : [];
    });
}

/**
 * Download the media an incoming message carried, if it carried any.
 *
 * The SDK's downloader picks the file and decrypts it. It returns one file
 * only, so a message carrying several images (or an album) delivers the one
 * the platform selected. A message with no media returns undefined, and so
 * does a download that fails — the sender's text still arrives either way.
 */
async function downloadMessageMedia(
    bot: WeChatBotLike,
    msg: IncomingLike,
    host: ChannelRuntimeHost,
): Promise<ChannelMediaRef[] | undefined> {
    if (!hasMedia(msg)) return undefined;
    let downloaded: DownloadedMediaLike | null;
    try {
        downloaded = await bot.download(msg);
    } catch {
        return undefined;
    }
    if (!downloaded) return undefined;
    const name = downloaded.fileName ?? (downloaded.type === "image" ? "image" : "file");
    return [
        {
            kind: downloaded.type === "image" ? "image" : "file",
            name,
            source: {
                kind: "base64",
                mimeType: host.mimeTypeFromName(name),
                data: downloaded.data.toString("base64"),
            },
        },
    ];
}

// Type-only SDK imports keep the optional channel out of sidecar startup.
const WIRE_KINDS = {
    1: "text",
    2: "image",
    3: "voice",
    4: "file",
    5: "video",
} as const satisfies Record<MessageItemType, MessageContentType>;

const RECENT_MESSAGES_PER_CHAT = 200;
const QUOTE_FALLBACK_WINDOW_MS = 10_000;

interface RecentWeChatEntry {
    msgId?: string;
    createTimeMs: number;
    text: string;
}

/**
 * In-memory per-chat ring buffer used only as a fallback when WeChat iLink
 * delivers a `ref_msg` shell (`type: 0`, no `text_item`/`title`) for a quoted
 * message.
 */
class RecentWeChatMessages {
    private readonly byChat = new Map<string, RecentWeChatEntry[]>();

    remember(chatId: string, entry: RecentWeChatEntry): void {
        const text = entry.text.trim();
        if (!text) return;
        let list = this.byChat.get(chatId);
        if (!list) {
            list = [];
            this.byChat.set(chatId, list);
        }
        list.push({ ...entry, text });
        if (list.length > RECENT_MESSAGES_PER_CHAT) list.shift();
    }

    lookup(chatId: string, msgId?: string, createTimeMs?: number): string | undefined {
        const list = this.byChat.get(chatId);
        if (!list?.length) return undefined;
        if (msgId && msgId !== "0") {
            const rounded = String(Number(msgId));
            for (let i = list.length - 1; i >= 0; i--) {
                const candidate = list[i];
                if (
                    candidate?.msgId === msgId ||
                    (rounded !== "NaN" && candidate?.msgId === rounded)
                ) {
                    return candidate.text;
                }
            }
        }
        if (typeof createTimeMs === "number" && Number.isFinite(createTimeMs) && createTimeMs > 0) {
            let best: RecentWeChatEntry | undefined;
            let bestDelta = QUOTE_FALLBACK_WINDOW_MS + 1;
            for (let i = list.length - 1; i >= 0; i--) {
                const candidate = list[i];
                if (!candidate) continue;
                const delta = Math.abs(candidate.createTimeMs - createTimeMs);
                if (delta < bestDelta) {
                    bestDelta = delta;
                    best = candidate;
                }
            }
            if (best) return best.text;
        }
        return undefined;
    }
}

function wechatQuotes(
    msg: IncomingLike,
    bot: WeChatBotLike,
    log: Logger,
    recent?: RecentWeChatMessages,
    chatId?: string,
): InboundQuote[] {
    // The SDK's projection overwrites quotedMessage for every ref_msg.
    const refs = (msg.raw.item_list ?? []).flatMap((item) => (item.ref_msg ? [item.ref_msg] : []));
    if (!refs.length) {
        const q = msg.quotedMessage;
        if (!q) return [];
        const text = q.text || q.title;
        return [{ kind: q.type ?? "text", ...(text ? { text } : {}) }];
    }
    const downloadRaw = bot.downloadRaw?.bind(bot);
    return refs.flatMap((ref): InboundQuote[] => {
        const item = ref.message_item;
        const kind = item ? WIRE_KINDS[item.type] : "text";
        if (kind === "file" || kind === "image") {
            const cdn = kind === "file" ? item?.file_item?.media : item?.image_item?.media;
            const length = item?.file_item?.len;
            const size = length ? Number(length) : undefined;
            return [
                {
                    kind,
                    name: item?.file_item?.file_name,
                    text: ref.title,
                    size:
                        size !== undefined && Number.isSafeInteger(size) && size >= 0
                            ? size
                            : undefined,
                    download:
                        cdn && downloadRaw
                            ? async () => ({
                                  buffer: await downloadRaw(cdn, item?.image_item?.aeskey),
                              })
                            : undefined,
                },
            ];
        }
        let text = item?.text_item?.text || item?.voice_item?.text || ref.title;
        if (!text && (kind === undefined || kind === "text")) {
            const refItem = item as
                | { type?: number; msg_id?: string; create_time_ms?: number }
                | undefined;
            const recovered = chatId
                ? recent?.lookup(chatId, refItem?.msg_id, refItem?.create_time_ms)
                : undefined;
            if (recovered) {
                text = recovered;
                log.info(
                    `wechat ref_msg had no body (type=${refItem?.type ?? "none"}, msg_id=${refItem?.msg_id ?? "none"}, create_time_ms=${refItem?.create_time_ms ?? "none"}); recovered from recent cache`,
                );
            } else {
                log.info(
                    `wechat ref_msg had no body (type=${refItem?.type ?? "none"}, msg_id=${refItem?.msg_id ?? "none"}, create_time_ms=${refItem?.create_time_ms ?? "none"}); keeping unavailable quote placeholder`,
                );
            }
        }
        return [{ kind: kind ?? "text", ...(text ? { text } : {}) }];
    });
}

/**
 * Download whatever the message carried and take the SDK's media lines out of
 * its text. Returns undefined for a message that is dropped: it carried media
 * the downloader could not fetch, so its text would be a placeholder where the
 * sender meant a picture.
 */
async function prepareInbound(
    ctx: ChannelContext,
    log: Logger,
    bot: WeChatBotLike,
    msg: IncomingLike,
    peerId: string,
    chatId: string,
    host: ChannelRuntimeHost,
    recent?: RecentWeChatMessages,
): Promise<PreparedInbound | undefined> {
    // platformMessageId must be stable across redeliveries (long-poll cursor
    // rewinds, iLink retries) so session.prompt's commandId dedup
    // catches them. `peerId-chatId` alone would also dedup two distinct
    // messages from the same peer; we tag on a monotonic upstream
    // identifier — message_id → client_id → seq → create_time_ms —
    // each stable for one delivery. The fallback chain is a safety
    // net for an SDK upgrade that drops `message_id`; the type
    // system forbids it today, the chain keeps us alive tomorrow.
    const raw = msg.raw;
    const platformMessageId = String(
        raw.message_id ?? raw.client_id ?? raw.seq ?? `${peerId}-${chatId}-${raw.create_time_ms}`,
    );
    const media = await downloadMessageMedia(bot, msg, host);
    if (hasMedia(msg) && !media) {
        log.warn(`media download failed, message dropped: ${platformMessageId}`);
        return undefined;
    }
    const text = media ? captionFor(msg.text, [media[0]?.name, ...sdkFileNames(msg)]) : msg.text;
    const quotes = wechatQuotes(msg, bot, log, recent, chatId);
    if (text.trim()) {
        recent?.remember(chatId, {
            msgId: platformMessageId,
            createTimeMs: raw.create_time_ms ?? Date.now(),
            text,
        });
    }
    return appendInboundQuotes(
        {
            platformMessageId,
            channelId: ctx.channelId,
            peerId,
            chatId,
            chatType: chatId !== peerId ? "group" : "single",
            // The SDK's text for a media message is derived from the media — a
            // placeholder, the media's url, its file name. A real caption is the
            // sender's words and stays; the rest would only be noise the model
            // reads past.
            text,
            media,
        },
        quotes,
        host,
    );
}

/** The slice of the SDK surface this channel uses. */
export interface WeChatBotLike {
    login(options?: { force?: boolean; callbacks?: SdkLoginCallbacks }): Promise<unknown>;
    start(): Promise<void>;
    stop(): void;
    send(userId: string, content: string | { file: Buffer; fileName: string }): Promise<void>;
    upload?(options: UploadOptions): Promise<UploadResult>;
    createMessage?(userId: string): MessageBuilder;
    sendRaw?(payload: ReturnType<MessageBuilder["build"]>): Promise<void>;
    onMessage(handler: (msg: IncomingLike) => void | Promise<void>): unknown;
    on(event: string, handler: (...args: unknown[]) => void): unknown;
    /** Fetch and decrypt a media file the platform offered. */
    download(message: IncomingLike): Promise<DownloadedMediaLike | null>;
    downloadRaw?(media: CDNMedia, aeskeyOverride?: string): Promise<Buffer>;
    readonly isRunning: boolean;
}

/** What the SDK's downloader returns for one media file. */
export interface DownloadedMediaLike {
    data: Buffer;
    type: "image" | "file" | "video" | "voice";
    fileName?: string;
}

/**
 * Every iLink message delivery on the wire carries `message_id` and
 * `create_time_ms` — server-assigned id + server epoch milliseconds. These
 * are the stable identity fields the platformMessageId fallback chain in
 * `bot.onMessage` dedups on; without them a retried long-poll delivery
 * gets a fresh `Date.now()` and `session.prompt` thinks it's a new prompt.
 *
 * Tightening them to required (instead of optional in `IncomingLike`) means
 * the TypeScript compiler flags an SDK upgrade that drops the field —
 * exactly the regression we want to catch.
 */
export interface IncomingBaseLike {
    userId: string;
    text: string;
    /**
     * The media the message carried.
     *
     * The SDK's downloader reads these arrays, so the seam keeps them: a
     * channel that does not look at them can still hand the message back to
     * the downloader unchanged.
     */
    quotedMessage?: QuotedMessage;
    images?: unknown[];
    files?: unknown[];
    voices?: unknown[];
    videos?: unknown[];
    raw: {
        item_list?: WireMessageItem[];
        message_id: number;
        create_time_ms: number;
    };
}

/**
 * Group / P2P / chat routing. `raw.group_id` is the chat id (iLink sends
 * `""` for 1:1 chats — the channel normalises that to `msg.userId`).
 */
export interface IncomingGroupLike extends IncomingBaseLike {
    raw: IncomingBaseLike["raw"] & { group_id?: string };
}

/**
 * Long-poll replay / cursor mechanics.
 *  - `raw.seq` is the per-peer monotonic cursor sequence (always present
 *    on every delivery; absent only on the very first one — the SDK may
 *    or may not include it, depending on the server's first-delivery flag).
 *  - `raw.client_id` is the cursor id the next long-poll should resume
 *    from. Set only on replayed deliveries.
 */
export interface IncomingReplayLike extends IncomingBaseLike {
    raw: IncomingBaseLike["raw"] & { seq?: number; client_id?: string };
}

/**
 * Composite shape every iLink delivery matches. Tests that exercise a
 * single path may use the narrower `IncomingGroupLike` /
 * `IncomingReplayLike` interfaces.
 */
export type IncomingLike = IncomingGroupLike & IncomingReplayLike;

/**
 * QR-flow callbacks. Must be passed to `login()`, NOT to the constructor:
 * despite what the SDK README shows, `client.login()` forwards only its own
 * `options.callbacks` and silently ignores constructor `loginCallbacks`, so
 * configuring them at construction time means the QR URL is never delivered.
 */
export interface SdkLoginCallbacks {
    onQrUrl: (url: string) => void;
    onScanned: () => void;
    onExpired: () => void;
    onVerifyCode: (isRetry: boolean) => Promise<string>;
}

export interface WeChatBotFactoryOptions {
    storage: SdkStorage;
    logger: SdkLogger;
}

/** The SDK's pluggable Storage contract. */
interface SdkStorage {
    get<T>(key: string): Promise<T | undefined>;
    set<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<void>;
    has(key: string): Promise<boolean>;
    clear(): Promise<void>;
}

interface SdkLogger {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
    child(context: string): SdkLogger;
}

interface WeChatClient {
    readonly bot: WeChatBotLike;
    readonly callbacks: SdkLoginCallbacks;
    readonly controller: AbortController;
    readonly binding: { value: string | undefined };
    readonly dispose: () => void;
    readonly drainStorage: () => Promise<void>;
}

export class WeChatChannel implements Channel {
    readonly manifest = wechatChannelManifest;

    constructor(private readonly options: WeChatChannelOptions) {}

    async start(ctx: ChannelContext): Promise<ChannelHandle> {
        const { broker, resolveRoute, listPeers, host } = this.options;
        const log = ctx.logger;
        const recent = new RecentWeChatMessages();
        const createClient = async (): Promise<WeChatClient> => {
            // The SDK cannot abort QR auth. Each client gets storage and callbacks
            // that become inert on cancellation; a replacement uses a fresh bot.
            const controller = new AbortController();
            const active = () => !controller.signal.aborted;
            // The poller retries network errors forever but emits nothing when one
            // succeeds again, so an `error` set by a blip would outlive the outage.
            // A cursor write (or an inbound message) proves a poll got through.
            // Only `error` is lifted: a mid-bind state belongs to the QR flow.
            const markHealthy = () => {
                if (!active()) return;
                if (broker.status(ctx.channelId).state === "error") {
                    broker.setState(ctx.channelId, "connected");
                }
            };
            const storage = createStorageAdapter(ctx, controller.signal, (key) => {
                if (key === CURSOR_KEY) markHealthy();
            });

            const bot = await (this.options.createBot ?? ((opts) => defaultCreateBot(opts, host)))({
                storage,
                logger: createLoggerAdapter(log),
            });
            const binding: { value: string | undefined } = { value: undefined };

            const callbacks: SdkLoginCallbacks = {
                onQrUrl: (url) => {
                    controller.signal.throwIfAborted();
                    broker.requestScan(ctx.channelId, url);
                },
                onScanned: () => {
                    controller.signal.throwIfAborted();
                    broker.setState(ctx.channelId, "scanned");
                },
                onExpired: () => {
                    controller.signal.throwIfAborted();
                    broker.setState(ctx.channelId, "expired");
                },
                onVerifyCode: async (isRetry) => {
                    controller.signal.throwIfAborted();
                    const code = await broker.requestVerifyCode(ctx.channelId, isRetry);
                    controller.signal.throwIfAborted();
                    return code;
                },
            };

            bot.on("login", () => {
                if (!active()) return;
                // The SDK has adopted the persisted credentials before emitting login.
                binding.value = ctx.config.getDeliveryBinding?.();
                broker.setState(ctx.channelId, "connected");
            });
            bot.on("poll:start", () => {
                // start() may still be awaiting notifyStart when cancellation stops it.
                if (!active()) queueMicrotask(() => bot.stop());
                else broker.setState(ctx.channelId, "connected");
            });
            // iLink revoked the token: the SDK wipes the stored credentials, so no
            // retry can recover — only a fresh QR scan.
            bot.on("session:expired", () => {
                if (!active()) return;
                binding.value = undefined;
                broker.setState(ctx.channelId, "unbound", {
                    message: "WeChat login expired — bind again to scan a new QR code",
                });
            });
            bot.on("session:restored", () => {
                if (active()) broker.setState(ctx.channelId, "connected");
            });
            bot.on("error", (e: unknown) => {
                if (!active()) return;
                // The SDK uses this event for polling, re-login, and inbound handlers.
                const { code } = classifySendError(e);
                log.error(`WeChat SDK error: ${code}`);
                broker.setState(ctx.channelId, "error", {
                    message: `WeChat connection error (${code})`,
                });
            });

            // A picture and the words sent with it are separate platform messages
            // with no guaranteed order between them, and the poller does not wait
            // for one batch before emitting the next. One prompt per message starts
            // a run on whichever arrives first and demotes the other to a follow-up
            // the model only sees after it has answered. Hold each chat's messages
            // for a short quiet window and submit them as one prompt instead.
            const batcher = new InboundBatcher<PreparedInbound | undefined>({
                quietMs: this.options.mergeWindowMs ?? DEFAULT_MERGE_WINDOW_MS,
                maxWaitMs: this.options.mergeMaxWaitMs ?? DEFAULT_MERGE_MAX_WAIT_MS,
                flush: (_key, items) => {
                    if (!active()) return;
                    // A dropped message (failed download) leaves a hole, not text.
                    const ready = items.filter(
                        (item): item is PreparedInbound => item !== undefined,
                    );
                    if (ready.length > 0) void submitPreparedBatch(ctx, log, ready);
                },
            });

            const recoverInbound = () => {
                if (!active()) return;
                void ctx.ingress
                    .recoverPrepared?.(
                        "wechat",
                        async (data) => {
                            const msg = data as IncomingLike;
                            return prepareInbound(
                                ctx,
                                log,
                                bot,
                                msg,
                                msg.userId,
                                msg.raw.group_id?.trim() || msg.userId,
                                host,
                                recent,
                            );
                        },
                        (message) => {
                            if (active())
                                batcher.push(
                                    `${message.peerId}\u0000${message.chatId}`,
                                    Promise.resolve({ ...message, media: message.media }),
                                );
                        },
                    )
                    .catch(() => log.error("inbox recovery failed"));
            };
            bot.on("poll:start", recoverInbound);
            recoverInbound();

            bot.onMessage((msg) => {
                if (!active()) return;
                markHealthy();
                // chatId groups a conversation: a group shares one session, a 1:1
                // chat falls back to the peer's own id.
                //
                // iLink sends group_id as an EMPTY STRING for 1:1 chats, not
                // undefined, so `??` would let "" through — and an empty chatId
                // produces a workspace key that parseImCwd cannot parse, which
                // silently breaks the reply path (no peer resolves for the session).
                const peerId = msg.userId;
                const chatId = msg.raw.group_id?.trim() || msg.userId;
                // The sender is part of the key as well as the chat: two people
                // writing in a group are two turns, not one.
                const source = {
                    platformMessageId: String(
                        msg.raw.message_id ??
                            msg.raw.client_id ??
                            msg.raw.seq ??
                            `${peerId}-${chatId}-${msg.raw.create_time_ms}`,
                    ),
                    channelId: ctx.channelId,
                    peerId,
                    chatId,
                    text: msg.text,
                    bindingId: binding.value,
                };
                const prepare = () =>
                    prepareInbound(ctx, log, bot, msg, peerId, chatId, host, recent);
                const prepared = ctx.ingress.prepare
                    ? ctx.ingress.prepare(source, { format: "wechat", data: msg }, prepare)
                    : prepare();
                batcher.push(
                    `${peerId}\u0000${chatId}`,
                    prepared.then((message) =>
                        message ? { ...message, media: message.media } : undefined,
                    ),
                );
                // SDKs that await callbacks can only advance after durable admission.
                return prepared.then(() => undefined);
            });

            return {
                bot,
                callbacks,
                controller,
                binding,
                dispose: () => batcher.dispose(),
                drainStorage: storage.drain,
            };
        };

        const client = await createClient();
        const handle = new WeChatChannelHandle(
            client,
            ctx,
            resolveRoute,
            broker,
            createClient,
            recent,
            host,
            listPeers ? () => listPeers(ctx.channelId) : undefined,
        );

        // Only auto-start when credentials already exist; a fresh install must
        // wait for an explicit bind rather than printing a QR nobody asked for.
        if (ctx.config.get(CREDENTIALS_KEY) !== undefined) {
            broker.setState(ctx.channelId, "connecting");
            void handle
                // Credentials exist, so this resolves without a QR; callbacks
                // are still passed in case they turn out to be stale.
                .login()
                .catch((e: unknown) => {
                    if (client.controller.signal.aborted) return;
                    const message = e instanceof Error ? e.message : String(e);
                    log.error(`auto-login failed: ${message}`);
                    broker.setState(ctx.channelId, "error", { message });
                });
        } else {
            broker.setState(ctx.channelId, "unbound");
        }

        return handle;
    }
}

class WeChatChannelHandle implements ChannelHandle {
    private generation = 0;
    private loginStarted = false;

    constructor(
        private client: WeChatClient,
        private readonly ctx: ChannelContext,
        private readonly resolveRoute: ChannelRouteResolver,
        private readonly broker: ChannelBindBrokerLike,
        private readonly createClient: () => Promise<WeChatClient>,
        private readonly recent: RecentWeChatMessages,
        private readonly host: ChannelRuntimeHost,
        readonly listPeers?: () => string[],
    ) {}

    private get bot(): WeChatBotLike {
        return this.client.bot;
    }

    getDeliveryBinding(): string | undefined {
        return this.client.binding.value;
    }

    async push(frame: ServerPush): Promise<void> {
        // A workspace-dimensioned interrupt notice (no session) can't be routed
        // through resolvePeer — broadcast it to every peer on the channel.
        if (frame.method === PushMethods.ImWorkspacesInvalidated) {
            const notice = interruptNoticeText();
            for (const userId of this.listPeers?.() ?? []) {
                for (const chunk of chunkText(notice, WECHAT_MAX_MESSAGE_LENGTH)) {
                    await this.bot.send(userId, chunk);
                }
            }
            return;
        }
        const text = extractReplyText(frame);
        if (!text) return;
        const sessionId = frame.session;
        if (!sessionId) return;
        const route = this.resolveRoute(sessionId);
        if (!route) {
            this.ctx.logger.child({ sid: sessionId }).warn("no peer for session, reply dropped");
            return;
        }
        const userId = route.peerId;
        for (const chunk of chunkText(text, WECHAT_MAX_MESSAGE_LENGTH)) {
            await this.bot.send(userId, chunk);
            this.recent.remember(route.chatId, { createTimeMs: Date.now(), text: chunk });
        }
    }

    async sendText(route: ImRoute, text: string): Promise<SendOutboundResult> {
        // `isRunning` is the SDK's own signal that the long-poll loop is up.
        // Before login or after a stop there is nothing to send through.
        if (!this.bot.isRunning) return { kind: "unavailable", code: "not_connected" };
        try {
            await this.bot.send(route.peerId, text);
            this.recent.remember(route.chatId, { createTimeMs: Date.now(), text });
            return { kind: "confirmed" };
        } catch (e) {
            const result = classifySendError(e);
            this.ctx.logger.warn(`WeChat text send failed: ${result.code}`);
            return result;
        }
    }

    async sendFile(
        route: ImRoute,
        file: OutboundFile,
        authorized: () => boolean,
    ): Promise<SendFileResult> {
        if (!this.bot.isRunning) return { kind: "unavailable", code: "not_connected" };
        if (!authorized()) return { kind: "permanentFailure", code: "revoked" };
        const bot = this.bot;
        // Prefer the two-phase upload -> sendRaw path (mirrors wecomChannel):
        // upload failures are safely retryable, while a retryable error during
        // sendRaw becomes `unknown` so ArtifactDeliverer does not duplicate-send.
        if (bot.upload && bot.createMessage && bot.sendRaw) {
            const generation = this.generation;
            let builder: MessageBuilder;
            try {
                // Fails fast with NoContextError before spending a CDN upload.
                builder = bot.createMessage(route.peerId);
            } catch (error) {
                const result = classifySendError(error);
                this.ctx.logger.warn(`WeChat attachment context check failed: ${result.code}`);
                return result;
            }
            const mime = this.host.mimeTypeFromName(file.fileName);
            const category = mime.startsWith("image/")
                ? "image"
                : mime.startsWith("video/")
                  ? "video"
                  : "file";
            // MediaType enum values from @wechatbot/wechatbot protocol/types: IMAGE=1, VIDEO=2, FILE=3
            const mediaType = category === "image" ? 1 : category === "video" ? 2 : 3;
            let uploaded: UploadResult;
            try {
                uploaded = await bot.upload({
                    data: file.data,
                    userId: route.peerId,
                    mediaType,
                });
            } catch (error) {
                const result = classifySendError(error);
                this.ctx.logger.warn(`WeChat attachment upload failed: ${result.code}`);
                return result;
            }
            if (this.bot !== bot || this.generation !== generation)
                return { kind: "permanentFailure", code: "binding_changed" };
            if (!authorized()) return { kind: "permanentFailure", code: "revoked" };
            if (category === "image") {
                builder.image({
                    media: uploaded.media,
                    midSize: uploaded.encryptedFileSize,
                });
            } else if (category === "video") {
                builder.video({
                    media: uploaded.media,
                    videoSize: uploaded.encryptedFileSize,
                });
            } else {
                builder.file({
                    media: uploaded.media,
                    fileName: file.fileName,
                    size: file.data.length,
                });
            }
            try {
                await bot.sendRaw(builder.build());
                return { kind: "confirmed" };
            } catch (error) {
                const classified = classifySendError(error);
                const result =
                    classified.kind === "retryable"
                        ? { kind: "unknown" as const, code: classified.code }
                        : classified;
                this.ctx.logger.warn(
                    `WeChat attachment send failed: ${result.code} (${result.kind})`,
                );
                return result;
            }
        }
        try {
            await bot.send(route.peerId, { file: file.data, fileName: file.fileName });
            return { kind: "confirmed" };
        } catch (error) {
            const result = classifySendError(error);
            this.ctx.logger.warn(`WeChat attachment send failed: ${result.code}`);
            return result;
        }
    }

    /** Runs the QR flow, then enters the long-poll loop. Callers must not await
     *  this in a request path: a human has to scan the code first. */
    async login(force?: boolean): Promise<void> {
        // The SDK can start QR recovery internally, outside this handle's login.
        if (this.loginStarted) this.cancelBinding();
        this.loginStarted = true;
        const generation = this.generation;
        if (this.client.controller.signal.aborted) {
            // A cancelled write may already be committing inside the config store.
            await this.client.drainStorage();
            if (generation !== this.generation) throw new Error("channel binding cancelled");
            const replacement = await this.createClient();
            if (generation !== this.generation) {
                replacement.controller.abort();
                replacement.bot.stop();
                replacement.dispose();
                throw new Error("channel binding cancelled");
            }
            this.client = replacement;
        }
        const client = this.client;
        client.controller.signal.throwIfAborted();
        this.broker.setState(this.ctx.channelId, "connecting");
        await client.bot.login({ force, callbacks: client.callbacks });
        client.controller.signal.throwIfAborted();
        client.binding.value = this.ctx.config.getDeliveryBinding?.();
        // SDK start resolves when polling ends; auth must release the send queue.
        if (!client.bot.isRunning)
            void client.bot.start().catch((error: unknown) => {
                if (client.controller.signal.aborted) return;
                this.broker.setState(this.ctx.channelId, "error", {
                    message: error instanceof Error ? error.message : String(error),
                });
            });
    }

    cancelBinding(): void {
        this.generation++;
        this.client.controller.abort(new Error("channel binding cancelled"));
        this.client.binding.value = undefined;
        this.broker.cancel(this.ctx.channelId, "channel binding cancelled");
        this.client.bot.stop();
        this.client.dispose();
    }

    async logout(): Promise<void> {
        this.cancelBinding();
        await this.client.drainStorage();
        // Wipe the whole store, not just credentials: the SDK persists cursor /
        // context_tokens / typing_tickets here too. Leaving context_tokens would
        // keep a roster of every peer who ever messaged the bot, plus per-peer
        // send authorization.
        await this.ctx.config.clear();
    }

    async close(): Promise<void> {
        this.broker.cancel(this.ctx.channelId, "channel closing");
        this.cancelBinding();
        await this.client.drainStorage();
    }
}

/** The SDK's storage key for the long-poll cursor (STORAGE_KEYS.CURSOR, not
 *  exported); rewritten after every successful poll. */
const CURSOR_KEY = "cursor";

/** Bridges the SDK's async Storage onto the synchronous ChannelConfigStore. */
function createStorageAdapter(
    ctx: ChannelContext,
    signal: AbortSignal,
    onSet: (key: string) => void,
): SdkStorage & { drain(): Promise<void> } {
    let writes: Promise<void> = Promise.resolve();
    const mutate = (write: () => Promise<void>, after?: () => void): Promise<void> => {
        const operation = (async () => {
            signal.throwIfAborted();
            await write();
            signal.throwIfAborted();
            after?.();
        })();
        const settled = operation.then(
            () => {},
            () => {},
        );
        writes = Promise.all([writes, settled]).then(() => {});
        return operation;
    };
    return {
        drain: () => writes,
        get: async <T>(key: string) => {
            signal.throwIfAborted();
            return ctx.config.get<T>(key);
        },
        set: <T>(key: string, value: T) =>
            mutate(
                () => ctx.config.set(key, value),
                () => onSet(key),
            ),
        delete: (key: string) => mutate(() => ctx.config.set(key, undefined)),
        has: async (key: string) => {
            signal.throwIfAborted();
            return ctx.config.get(key) !== undefined;
        },
        // SDK contract: clear() wipes everything, not just credentials.
        clear: () => mutate(() => ctx.config.clear()),
    };
}

/** The SDK's child(context) takes a string; ours takes fields. */
function createLoggerAdapter(log: Logger): SdkLogger {
    const wrap = (l: Logger, scope?: string): SdkLogger => ({
        // debug stays debug — the SDK's debug lines embed raw peer userIds
        // ("Sent text to ..."), and info is the default threshold that lands
        // in taco-desktop.log. Promoting them to info would leak PII to disk
        // for every reply. See LogFields doc (logger.ts).
        debug: (m) => l.debug(m),
        info: (m) => l.info(m),
        warn: (m) => l.warn(m),
        error: (m) => l.error(scope === "poller" ? "WeChat long poll failed" : m),
        child: (context) => wrap(l.child({ scope: context }), context),
    });
    return wrap(log);
}

async function defaultCreateBot(
    opts: WeChatBotFactoryOptions,
    host: ChannelRuntimeHost,
): Promise<WeChatBotLike> {
    const { WeChatBot } = (await host.loadSdk("wechat")) as typeof import("@wechatbot/wechatbot");
    // No loginCallbacks here on purpose — see SdkLoginCallbacks.
    //
    // botAgent identifies the driving app to the iLink API (sent as
    // base_info.bot_agent on every request). We stamp "taco/<version>" so
    // iLink operators can distinguish taco traffic from raw SDK users
    // for capacity / audit purposes — same convention as the sidecar's
    // own user-agent header in attachedSession.ts.
    return new WeChatBot({
        storage: opts.storage,
        logger: opts.logger,
        botAgent: `taco/${host.sidecarVersion()}`,
    }) as unknown as WeChatBotLike;
}
