/**
 * WeCom (企业微信) aibot channel over the official Node SDK.
 *
 * The SDK connects via WebSocket long-poll to `wss://openws.work.weixin.qq.com`,
 * auto-authenticates with botId + secret, and emits typed events (`message.text`,
 * `authenticated`, `disconnected`, …). The channel does NOT use the QR / verify
 * code flow — admin-issued static credentials come in via channels.bind and are
 * persisted to the channel's `ChannelConfigStore` under the shared
 * CREDENTIALS_KEY so `hasStoredCredentials` (and therefore the Bind-vs-Rebind
 * card on the desktop) reads them consistently with wechat.
 *
 * start() returns synchronously (ChannelRegistry.loadAndStart awaits it before
 * sending the hello frame; an async auth wait here would block startup). When
 * stored credentials exist we kick connect in the background and let the SDK
 * events drive the bind broker through connecting → connected; without
 * credentials the broker sits in `unbound` until a bind carries botId+secret.
 *
 * Every (re)connect builds a fresh client: `WSClient` copies botId/secret into
 * its connection manager once, in the constructor, so calling connect() again
 * on an existing instance re-sends the credentials it was born with.
 */

import type { ChannelsBindCreds, ImRoute, ServerPush } from "@taco-ai/protocol";
import type { QuoteContent, Logger as SdkLogger, SendMsgBody } from "@wecom/aibot-node-sdk";
import {
    type Channel,
    type ChannelBindBrokerLike,
    type ChannelContext,
    type ChannelHandle,
    type ChannelRouteResolver,
    type ChannelRuntimeHost,
    CREDENTIALS_KEY,
    type Logger,
    type OutboundFile,
    type SendFileResult,
    type SendOutboundResult,
} from "../contract.ts";
import { chunkText, extractReplyText } from "../shared/channelReply.ts";
import {
    DEFAULT_MERGE_MAX_WAIT_MS,
    DEFAULT_MERGE_WINDOW_MS,
    InboundBatcher,
    type PreparedInbound,
    submitPreparedBatch,
} from "../shared/inboundBatcher.ts";
import { appendInboundQuotes, type InboundQuote } from "../shared/inboundQuotes.ts";
import { classifySendError } from "../shared/sendErrors.ts";
import { wecomChannelManifest } from "./manifest.ts";

const WECOM_MAX_MESSAGE_LENGTH = wecomChannelManifest.capabilities.maxMessageLength;

/** Structural slice of `WSClient` this channel uses. The default factory
 *  casts the real SDK class to this; tests inject a FakeClient that
 *  implements it (extends EventEmitter). */
export interface WeComClientLike {
    connect(): unknown;
    disconnect(): void;
    on(event: string, handler: (...args: unknown[]) => void): unknown;
    /** Present on EventEmitter-backed clients (the SDK's WSClient, test
     *  fakes). Lets closeClient() drop the previous client's handlers so the
     *  discarded instance — and the closure its handlers capture — is not
     *  held reachable by SDK internals across rebinds. */
    removeAllListeners?(): void;
    sendMessage(chatid: string, body: SendMsgBody): Promise<unknown>;
    uploadMedia?(
        data: Buffer,
        options: { type: "file"; filename: string },
    ): Promise<{ media_id: string }>;
    /** Fetch a media file the platform offered. The SDK decrypts it. */
    downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>;
}

/** Minimum aibot text frame this channel reads. Fields beyond what's consumed
 *  here are ignored; SDK upgrades that rename a wire field surface as a type
 *  error against this structural interface. */
export interface WeComTextFrameLike {
    body?: {
        quote?: QuoteContent;
        msgid?: string;
        chatid?: string;
        chattype?: "single" | "group";
        from?: { userid?: string };
        text?: { content?: string };
    };
}

/**
 * The parts of an image / file frame this channel reads.
 *
 * The platform's download URL is valid for five minutes and the body is
 * encrypted, so the bytes come from the SDK's own downloader rather than a
 * plain fetch.
 */
export interface WeComMediaFrameLike {
    body?: {
        quote?: QuoteContent;
        msgid?: string;
        chatid?: string;
        chattype?: "single" | "group";
        from?: { userid?: string };
        image?: { url?: string; aeskey?: string };
        file?: { url?: string; aeskey?: string };
    };
}

function wecomQuotes(quote: QuoteContent | undefined, client: WeComClientLike): InboundQuote[] {
    if (!quote) return [];
    if (quote.msgtype === "mixed")
        return (quote.mixed?.msg_item ?? []).flatMap((item) => wecomQuotes(item, client));
    const kind = quote.msgtype;
    if (kind === "image" || kind === "file") {
        const media = quote[kind];
        return [
            {
                kind,
                download: media?.url
                    ? () => client.downloadFile(media.url, media.aeskey)
                    : undefined,
            },
        ];
    }
    if (kind !== "text" && kind !== "voice") return [];
    const text = quote[kind]?.content;
    return text || kind === "voice" ? [{ kind, text }] : [];
}

export interface WeComChannelOptions {
    broker: ChannelBindBrokerLike;
    resolveRoute: ChannelRouteResolver;
    /** Narrow sidecar host services (MIME lookup, quote formatting, SDK loader). */
    host: ChannelRuntimeHost;
    /** Injectable for tests; defaults to the real `WSClient` cast structurally. */
    createClient?: (opts: WeComClientFactoryOptions) => WeComClientLike;
    /** Quiet window that closes a chat's inbound batch. Tests set 0. */
    mergeWindowMs?: number;
    /** Upper bound on how long a batch's first message waits for the window. */
    mergeMaxWaitMs?: number;
}

export interface WeComClientFactoryOptions {
    botId: string;
    secret: string;
    logger: SdkLogger;
}

export class WeComChannel implements Channel {
    readonly manifest = wecomChannelManifest;

    constructor(private readonly options: WeComChannelOptions) {}

    async start(ctx: ChannelContext): Promise<ChannelHandle> {
        const { broker, resolveRoute, host } = this.options;
        const creds = ctx.config.get<ChannelsBindCreds>(CREDENTIALS_KEY) ?? {};
        const handle = new WeComChannelHandle(
            ctx,
            broker,
            resolveRoute,
            this.options.createClient ?? (await loadDefaultCreateClient(host)),
            host,
            {
                mergeWindowMs: this.options.mergeWindowMs ?? DEFAULT_MERGE_WINDOW_MS,
                mergeMaxWaitMs: this.options.mergeMaxWaitMs ?? DEFAULT_MERGE_MAX_WAIT_MS,
            },
        );

        // Auto-connect when credentials are already on disk (channel was
        // bound on a previous run); otherwise wait for an explicit bind that
        // carries botId + secret over channels.bind.
        if (creds.botId && creds.secret) {
            handle.reconnect(creds);
        } else {
            broker.setState(ctx.channelId, "unbound");
        }
        return handle;
    }
}

export class WeComChannelHandle implements ChannelHandle {
    /** Undefined until the first `reconnect` — a channel with no stored
     *  credentials holds no client at all, so a push before bind is dropped
     *  instead of being sent over an unauthenticated socket. */
    private client?: WeComClientLike;
    private clientBinding?: string;
    private bindingGeneration = 0;
    /** Set while a disconnect() we initiated is in flight, so the SDK's
     *  `disconnected` event doesn't surface as a broker error. Cleared by the
     *  next reconnect, since each reconnect builds a fresh client. */
    private intentionalClose = false;
    /** One per live client; a stale client's handlers never reach the new one. */
    private batcher?: InboundBatcher<PreparedInbound | undefined>;

    constructor(
        private readonly ctx: ChannelContext,
        private readonly broker: ChannelBindBrokerLike,
        private readonly resolveRoute: ChannelRouteResolver,
        private readonly createClient: (opts: WeComClientFactoryOptions) => WeComClientLike,
        private readonly host: ChannelRuntimeHost,
        private readonly batchWindow: { mergeWindowMs: number; mergeMaxWaitMs: number } = {
            mergeWindowMs: DEFAULT_MERGE_WINDOW_MS,
            mergeMaxWaitMs: DEFAULT_MERGE_MAX_WAIT_MS,
        },
    ) {}

    getDeliveryBinding(): string | undefined {
        return this.clientBinding;
    }

    cancelBinding(): void {
        this.bindingGeneration++;
    }

    async push(frame: ServerPush): Promise<void> {
        const text = extractReplyText(frame);
        if (!text) return;
        const sessionId = frame.session;
        if (!sessionId) return;
        const client = this.client;
        if (!client) {
            this.ctx.logger.child({ sid: sessionId }).warn("channel not connected, reply dropped");
            return;
        }
        const route = this.resolveRoute(sessionId);
        if (!route) {
            this.ctx.logger.child({ sid: sessionId }).warn("no peer for session, reply dropped");
            return;
        }
        for (const chunk of chunkText(text, WECOM_MAX_MESSAGE_LENGTH)) {
            await client.sendMessage(route.chatId, {
                msgtype: "markdown",
                markdown: { content: chunk },
            });
        }
    }

    async sendText(route: ImRoute, text: string): Promise<SendOutboundResult> {
        const client = this.client;
        // No client means no credentials were ever bound, or the channel was
        // logged out. Sending anyway would go over an unauthenticated socket.
        if (!client) return { kind: "unavailable", code: "not_connected" };
        if (this.broker.status(this.ctx.channelId).state !== "connected") {
            return { kind: "unavailable", code: "not_connected" };
        }
        try {
            // sendMessage, not reply: a background result lands long after the
            // inbound frame, past any reply window.
            await client.sendMessage(route.chatId, {
                msgtype: "markdown",
                markdown: { content: text },
            });
            return { kind: "confirmed" };
        } catch (e) {
            return classifySendError(e);
        }
    }

    async sendFile(
        route: ImRoute,
        file: OutboundFile,
        authorized: () => boolean,
    ): Promise<SendFileResult> {
        const client = this.client;
        if (!client || this.broker.status(this.ctx.channelId).state !== "connected")
            return { kind: "unavailable", code: "not_connected" };
        if (!client.uploadMedia) return { kind: "permanentFailure", code: "unsupported" };
        if (!authorized()) return { kind: "permanentFailure", code: "revoked" };
        if (!file.data.length) return { kind: "permanentFailure", code: "empty_file" };
        const generation = this.bindingGeneration;
        let media: { media_id: string };
        try {
            media = await client.uploadMedia(file.data, { type: "file", filename: file.fileName });
        } catch (error) {
            const failure = classifySendError(error);
            this.ctx.logger.warn(`WeCom attachment upload failed: ${failure.code}`);
            return failure;
        }
        if (this.client !== client || this.bindingGeneration !== generation)
            return { kind: "permanentFailure", code: "binding_changed" };
        if (!authorized()) return { kind: "permanentFailure", code: "revoked" };
        try {
            await client.sendMessage(route.chatId, {
                msgtype: "file",
                file: { media_id: media.media_id },
            });
            return { kind: "confirmed" };
        } catch (error) {
            const classified = classifySendError(error);
            const result =
                classified.kind === "retryable"
                    ? { kind: "unknown" as const, code: classified.code }
                    : classified;
            this.ctx.logger.warn(`WeCom attachment send failed: ${result.code} (${result.kind})`);
            return result;
        }
    }

    /** Tears down any live client and builds a new one bound to `creds`, then
     *  kicks connect. Synchronous: auth progress arrives out-of-band through
     *  the SDK's `authenticated` / `disconnected` events.
     *
     *  Not part of the ChannelHandle contract — callers outside this module
     *  reach it only as `handle.reconnect` after casting to the concrete
     *  class (WeComChannel.start uses it to auto-connect on load). The public
     *  entry points are login() (with fresh creds) and
     *  retryWithStoredCreds() (with whatever is on disk). */
    reconnect(creds: ChannelsBindCreds): void {
        this.closeClient();
        const client = this.createClient({
            botId: creds.botId ?? "",
            secret: creds.secret ?? "",
            logger: createLoggerAdapter(this.ctx.logger),
        });
        this.client = client;
        // Config may already name another account while this client is offline.
        this.clientBinding = this.ctx.config.getDeliveryBinding?.();
        this.intentionalClose = false;
        this.attachHandlers(client);

        this.broker.setState(this.ctx.channelId, "connecting");
        try {
            client.connect();
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            this.broker.setState(this.ctx.channelId, "error", { message });
        }
    }

    private attachHandlers(client: WeComClientLike): void {
        const { ctx, broker } = this;
        // Every handler exits when `client` is no longer the current one: a
        // superseded client can still emit (its socket teardown is async), and
        // its late `disconnected` must not clobber the new client's state.
        const stale = () => this.client !== client;

        // Picture and wording arrive as separate frames, so a chat's messages
        // are held for a short window and submitted as one prompt.
        this.batcher?.dispose();
        this.batcher = new InboundBatcher<PreparedInbound | undefined>({
            quietMs: this.batchWindow.mergeWindowMs,
            maxWaitMs: this.batchWindow.mergeMaxWaitMs,
            flush: (_key, items) => {
                const ready = items.filter((item): item is PreparedInbound => item !== undefined);
                if (ready.length > 0) void submitPreparedBatch(this.ctx, this.ctx.logger, ready);
            },
        });

        client.on("authenticated", () => {
            if (stale()) return;
            broker.setState(ctx.channelId, "connected");
            void ctx.ingress
                .recoverPrepared?.(
                    "wecom",
                    (data) => this.prepareStored(client, data),
                    (message) => {
                        if (!stale())
                            this.enqueue(
                                message.peerId,
                                message.chatId,
                                Promise.resolve({ ...message, media: message.media }),
                            );
                    },
                )
                .catch(() => ctx.logger.error("inbox recovery failed"));
        });
        client.on("error", (...args: unknown[]) => {
            if (stale()) return;
            const message = args
                .map((a) => (a instanceof Error ? a.message : String(a)))
                .join("; ");
            broker.setState(ctx.channelId, "error", { message });
        });
        client.on("disconnected", (...args: unknown[]) => {
            if (stale() || this.intentionalClose) return;
            const reason = args.map((a) => String(a)).join("; ");
            broker.setState(ctx.channelId, "error", { message: `disconnected: ${reason}` });
        });

        client.on("message.image", (...args: unknown[]) => {
            if (stale()) return;
            const frame = args[0] as WeComMediaFrameLike | undefined;
            const media = frame?.body?.image;
            if (!frame?.body?.msgid || !media?.url) return;
            const peerId = frame.body.from?.userid;
            if (!peerId) return;
            this.enqueue(
                peerId,
                frame.body.chatid,
                this.prepareReceived(
                    client,
                    frame.body.msgid,
                    peerId,
                    frame.body.chatid,
                    {
                        url: media.url,
                        aesKey: media.aeskey,
                        name: "image",
                        kind: "image",
                    },
                    "",
                    frame.body.quote,
                    frame.body.chattype,
                ),
            );
        });

        client.on("message.file", (...args: unknown[]) => {
            if (stale()) return;
            const frame = args[0] as WeComMediaFrameLike | undefined;
            const media = frame?.body?.file;
            if (!frame?.body?.msgid || !media?.url) return;
            const peerId = frame.body.from?.userid;
            if (!peerId) return;
            this.enqueue(
                peerId,
                frame.body.chatid,
                this.prepareReceived(
                    client,
                    frame.body.msgid,
                    peerId,
                    frame.body.chatid,
                    {
                        url: media.url,
                        aesKey: media.aeskey,
                        name: "file",
                        kind: "file",
                    },
                    "",
                    frame.body.quote,
                    frame.body.chattype,
                ),
            );
        });

        client.on("message.text", (...args: unknown[]) => {
            if (stale()) return;
            const frame = args[0] as WeComTextFrameLike | undefined;
            const body = frame?.body;
            if (
                !body ||
                typeof body.msgid !== "string" ||
                !body.msgid.trim() ||
                (!body.text?.content && !body.quote)
            )
                return;
            // chatId groups a conversation: a group shares one session, a 1:1
            // chat falls back to the peer's own id. aibot sends `chatid`
            // as "" for 1:1 — normalise that to the userid so
            // parseImCwd / makeImCwd always sees a non-empty third segment.
            const peerId = body.from?.userid;
            if (!peerId) return;
            const chatId = body.chatid?.trim() || peerId;
            // platformMessageId is the SDK's server-assigned `msgid`; it is
            // stable across long-poll retries (the SDK dedups on its own
            // cursor) so session.prompt's commandId idempotency catches
            // redeliveries. Falling back to the user/chat pair is a safety
            // net for an SDK upgrade that drops the field.
            const platformMessageId = body.msgid;
            const chatType: "single" | "group" =
                body.chattype ?? (body.chatid?.trim() ? "group" : "single");
            this.enqueue(
                peerId,
                chatId,
                this.prepareReceived(
                    client,
                    platformMessageId,
                    peerId,
                    chatId,
                    undefined,
                    body.text?.content,
                    body.quote,
                    chatType,
                ),
            );
        });
    }

    /**
     * Queue one message into its chat's batch. The sender is part of the key:
     * two people writing in a group are two turns, not one.
     */
    private enqueue(
        peerId: string,
        chatId: string | undefined,
        item: Promise<PreparedInbound | undefined>,
    ): void {
        this.batcher?.push(`${peerId}\u0000${chatId?.trim() || peerId}`, item);
    }

    private async prepareStored(client: WeComClientLike, data: unknown) {
        const stored = data as {
            platformMessageId: string;
            peerId: string;
            chatId: string;
            chatType?: "single" | "group";
            text: string;
            quote?: QuoteContent;
            media?: { url: string; aesKey?: string; name: string; kind: "image" | "file" };
        };
        const chatType = stored.chatType ?? (stored.chatId !== stored.peerId ? "group" : "single");
        const item = stored.media
            ? await this.prepareMedia(
                  client,
                  stored.platformMessageId,
                  stored.peerId,
                  stored.chatId,
                  stored.media,
                  chatType,
              )
            : {
                  platformMessageId: stored.platformMessageId,
                  peerId: stored.peerId,
                  chatId: stored.chatId,
                  chatType,
                  text: stored.text,
                  channelId: this.ctx.channelId,
                  media: undefined,
              };
        if (!item) return undefined;
        const refs = wecomQuotes(stored.quote, client);
        if (!item.text && !item.media?.length && !refs.length) return undefined;
        return appendInboundQuotes(item, refs, this.host);
    }

    private async prepareReceived(
        client: WeComClientLike,
        platformMessageId: string,
        peerId: string,
        chatId: string | undefined,
        media?: { url: string; aesKey?: string; name: string; kind: "image" | "file" },
        text = "",
        quote?: QuoteContent,
        chatType?: "single" | "group",
    ): Promise<PreparedInbound | undefined> {
        const resolvedChatId = chatId?.trim() || peerId;
        const data = {
            platformMessageId,
            peerId,
            chatId: resolvedChatId,
            chatType: chatType ?? (resolvedChatId !== peerId ? "group" : "single"),
            media,
            text,
            quote,
        };
        const prepare = () => this.prepareStored(client, data);
        const message = this.ctx.ingress.prepare
            ? await this.ctx.ingress.prepare(
                  {
                      ...data,
                      media: undefined,
                      channelId: this.ctx.channelId,
                      bindingId: this.clientBinding,
                  },
                  { format: "wecom", data },
                  prepare,
              )
            : await prepare();
        return message ? { ...message, media: message.media } : undefined;
    }

    /**
     * Download a media file the platform sent and turn it into a batch item.
     *
     * The download happens here rather than in the sidecar because the SDK
     * holds the decryption key: the platform's URL serves an encrypted body
     * that only the SDK's downloader can turn into bytes. A failed download
     * yields undefined, which the batch drops rather than submitting a
     * placeholder.
     */
    private async prepareMedia(
        client: WeComClientLike,
        platformMessageId: string,
        peerId: string,
        chatId: string | undefined,
        media: { url: string; aesKey?: string; name: string; kind: "image" | "file" },
        chatType?: "single" | "group",
    ): Promise<PreparedInbound | undefined> {
        let downloaded: { buffer: Buffer; filename?: string };
        try {
            downloaded = await client.downloadFile(media.url, media.aesKey);
        } catch (e) {
            this.ctx.logger.warn(
                `media download failed (${platformMessageId}): ${e instanceof Error ? e.message : String(e)}`,
            );
            return undefined;
        }
        const name = downloaded.filename ?? media.name;
        const resolvedChatId = chatId?.trim() || peerId;
        return {
            platformMessageId,
            channelId: this.ctx.channelId,
            peerId,
            chatId: resolvedChatId,
            chatType: chatType ?? (resolvedChatId !== peerId ? "group" : "single"),
            text: "",
            media: [
                {
                    kind: media.kind,
                    name,
                    source: {
                        kind: "base64",
                        mimeType: this.host.mimeTypeFromName(name),
                        data: downloaded.buffer.toString("base64"),
                    },
                },
            ],
        };
    }

    /** Drops the current client, marking the disconnect intentional so its
     *  teardown events are ignored. */
    private closeClient(): void {
        const client = this.client;
        if (!client) return;
        this.intentionalClose = true;
        this.client = undefined;
        this.clientBinding = undefined;
        try {
            client.disconnect();
        } catch {
            // Best-effort: the instance is being discarded either way.
        }
        // Drop the previous client's listeners too. Not strictly required for
        // GC (an unreferenced instance is collected whole, cycles and all), but
        // a defensive guarantee that a rebind cycle never leaves stale handlers
        // reachable from SDK internals. The stale() guard already neutralises
        // any late emission; this severs the reference outright.
        client.removeAllListeners?.();
    }

    /** Persists `creds` and reconnects the WS with them. Resolves once
     *  connect() is kicked — auth progress arrives out-of-band via
     *  `authenticated`/`disconnected` events, matching the fire-and-forget
     *  contract of the bind RPC.
     *
     *  `force` mirrors wechat's "discard stored creds and re-run bind" — for
     *  wecom there is no QR re-run; force without fresh creds is rejected
     *  so callers cannot silently keep stale ones. */
    async login(force?: boolean, creds?: ChannelsBindCreds): Promise<void> {
        const generation = this.bindingGeneration;
        let next = creds;
        if (!next) {
            if (force) {
                throw new Error("wecom login with force requires fresh botId + secret in creds");
            }
            const stored = this.ctx.config.get<ChannelsBindCreds>(CREDENTIALS_KEY);
            if (!stored?.botId || !stored?.secret) {
                throw new Error(
                    "wecom login requires botId and secret — provide them via channels.bind creds or bind first",
                );
            }
            next = stored;
        }
        await this.ctx.config.set(CREDENTIALS_KEY, next);
        if (generation !== this.bindingGeneration) throw new Error("channel binding cancelled");
        this.reconnect(next);
    }

    async logout(): Promise<void> {
        this.cancelBinding();
        this.closeClient();
        // Wipe the whole store, not just credentials: the store may carry
        // future per-channel runtime state. clear() mirrors wechat semantics
        // and re-seeds from the (empty) taco.json config block on next start.
        await this.ctx.config.clear();
        // Mirror wechat's server-side `reset`: without it, the broker keeps
        // showing the pre-unbind state ("connected", "error") and the UI
        // offers Rebind where Bind is correct.
        this.broker.setState(this.ctx.channelId, "unbound");
    }

    /** Reconnect using whatever credentials are already on disk. Network
     *  drops reconnect on their own; this is the way back once the SDK stops
     *  for good (auth-failure budget exhausted, or kicked by a newer
     *  connection). Rebuilds the client from scratch — the cached WSClient
     *  can no longer be coaxed into another attempt — using the same
     *  botId/secret. */
    async retryWithStoredCreds(): Promise<void> {
        const stored = this.ctx.config.get<ChannelsBindCreds>(CREDENTIALS_KEY);
        if (!stored?.botId || !stored?.secret) {
            throw new Error("wecom retry requires stored botId and secret — bind first");
        }
        this.reconnect(stored);
    }

    async close(): Promise<void> {
        this.cancelBinding();
        this.broker.cancel(this.ctx.channelId, "channel closing");
        this.closeClient();
        this.batcher?.dispose();
    }
}

/** Cast the real SDK class to the structural seam. The WSClient signature
 *  (`sendMessage(chatid, SendMsgBody)`, `on(event: K, listener)`) is a strict
 *  superset of WeComClientLike — the cast narrows without losing calls. */
async function loadDefaultCreateClient(
    host: ChannelRuntimeHost,
): Promise<(opts: WeComClientFactoryOptions) => WeComClientLike> {
    const { WSClient } = (await host.loadSdk("wecom")) as typeof import("@wecom/aibot-node-sdk");
    return (opts) => {
        const client = new WSClient({
            botId: opts.botId,
            secret: opts.secret,
            logger: opts.logger,
            // The SDK's default budget (10 attempts, ~3 min of back-off) gives up
            // on any outage longer than that, leaving the channel dead until a
            // manual retry. Auth failures keep their own finite budget, so a wrong
            // secret still stops.
            maxReconnectAttempts: -1,
        });
        return client as unknown as WeComClientLike;
    };
}

/** Bridges the sidecar's single-arg Logger to the SDK's variadic Logger.
 *  Mirrors wechatChannel's createLoggerAdapter: keep `debug` at `debug` so
 *  SDK lines that embed peer identifiers never get promoted to `info` (which
 *  is the threshold that lands in taco-desktop.log).
 *
 *  Trailing args carry the diagnostic payload — the SDK logs the offending
 *  frame and the underlying error message that way ("Received unknown frame
 *  (ignored):", "Failed to send auth frame:"), so dropping them leaves a
 *  message that ends in a bare colon. They are folded into the single-arg
 *  message at warn/error only; a raw frame may embed peer identifiers, and
 *  `debug` is below the threshold that reaches disk.
 *
 *  debug/info deliberately do NOT fold. debug never reaches disk, so its
 *  payload is moot, and info's would reach the threshold — if the SDK ever
 *  starts passing peer data to info, folding it here would leak PII to
 *  taco-desktop.log. warn/error are the diagnostic surfaces, so they get the
 *  full message. */
function createLoggerAdapter(log: Logger): SdkLogger {
    const fold = (m: string, rest: unknown[]): string =>
        rest.length === 0 ? m : `${m} ${rest.map(formatSdkArg).join(" ")}`;
    const wrap = (l: Logger): SdkLogger => ({
        debug: (m, ..._rest) => l.debug(m),
        info: (m, ..._rest) => l.info(m),
        warn: (m, ...rest) => l.warn(fold(m, rest)),
        error: (m, ...rest) => l.error(fold(m, rest)),
    });
    return wrap(log);
}

/** Truncated so an oversized frame can't blow up a log line. */
const SDK_LOG_ARG_MAX = 512;

function formatSdkArg(a: unknown): string {
    const s = a instanceof Error ? a.message : String(a);
    return s.length > SDK_LOG_ARG_MAX ? `${s.slice(0, SDK_LOG_ARG_MAX)}…` : s;
}
