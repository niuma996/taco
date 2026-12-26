import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { MockChannelHandle } from "@taco-ai/builtin-channels/mock";
import { MockChannel } from "@taco-ai/builtin-channels/mock";
import { interruptNoticeText } from "@taco-ai/builtin-channels/reply";
import type {
    DownloadedMediaLike,
    IncomingLike,
    SdkLoginCallbacks,
    WeChatBotFactoryOptions,
    WeChatBotLike,
} from "@taco-ai/builtin-channels/wechat";
import { WeChatChannel } from "@taco-ai/builtin-channels/wechat";
import { wechatChannelManifest } from "@taco-ai/builtin-channels/wechat/manifest";
import type {
    WeComChannelHandle,
    WeComClientFactoryOptions,
    WeComClientLike,
    WeComMediaFrameLike,
    WeComTextFrameLike,
} from "@taco-ai/builtin-channels/wecom";
import { WeComChannel } from "@taco-ai/builtin-channels/wecom";
import type { ChannelsBindCreds, ServerPush } from "@taco-ai/protocol";
import { PushMethods } from "@taco-ai/protocol";
import { composePrompt } from "../../src/attachments/composePrompt.ts";
import { viewUserContent } from "../../src/attachments/userMessageView.ts";
import { builtinChannelHost } from "../../src/channels/builtinHosts.ts";
import { ChannelBindBroker } from "../../src/channels/channelBindBroker.ts";
import { CREDENTIALS_KEY, FileChannelConfigStore } from "../../src/channels/channelConfigStore.ts";
import { stageMedia, withUndeliveredNote } from "../../src/channels/ingress.ts";
import type {
    ChannelConfigStore,
    ChannelContext,
    ChannelInboundMessage,
    Logger,
} from "../../src/channels/types.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";
import { stubModelFetch } from "../_helpers/stubModelFetch.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

describe("wechatChannel", () => {
    function silentLogger(): Logger {
        const l: Logger = {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
            child: () => l,
        };
        return l;
    }

    function memoryStore(initial: Record<string, unknown> = {}): ChannelConfigStore {
        const map = new Map(Object.entries(initial));
        return {
            get: <T>(name: string) => map.get(name) as T | undefined,
            getDeliveryBinding: () => (map.has(CREDENTIALS_KEY) ? "test-binding" : undefined),
            set: async <T>(name: string, value: T) => {
                if (value === undefined) map.delete(name);
                else map.set(name, value);
            },
            clear: async () => map.clear(),
        };
    }

    class FakeBot implements WeChatBotLike {
        loginCalls = 0;
        startCalls = 0;
        stopCalls = 0;
        readonly sent: { userId: string; text?: string; file?: Buffer; fileName?: string }[] = [];
        private messageHandler?: (msg: IncomingLike) => void | Promise<void>;
        private readonly listeners = new Map<string, ((...a: unknown[]) => void)[]>();
        isRunning = false;

        /** Callbacks and force flags seen by each login() call. */
        readonly loginCallbacks: (SdkLoginCallbacks | undefined)[] = [];
        readonly loginForces: (boolean | undefined)[] = [];

        async login(options?: {
            force?: boolean;
            callbacks?: SdkLoginCallbacks;
        }): Promise<unknown> {
            this.loginCalls += 1;
            this.loginCallbacks.push(options?.callbacks);
            this.loginForces.push(options?.force);
            return {};
        }
        async start(): Promise<void> {
            this.startCalls += 1;
            this.isRunning = true;
        }
        stop(): void {
            this.stopCalls += 1;
            this.isRunning = false;
        }
        /** When set, the next sends reject with it instead of recording. */
        sendError?: unknown;
        async send(
            userId: string,
            content: string | { file: Buffer; fileName?: string },
        ): Promise<{ messageId?: string }> {
            if (this.sendError !== undefined) throw this.sendError;
            this.sent.push({
                userId,
                ...(typeof content === "string" ? { text: content } : content),
            });
            return { messageId: `sent-${this.sent.length}` };
        }
        onMessage(handler: (msg: IncomingLike) => void | Promise<void>): unknown {
            this.messageHandler = handler;
            return this;
        }
        /** What the next download call returns; null means "no media". */
        downloadResult: DownloadedMediaLike | null = null;
        downloadRaw: WeChatBotLike["downloadRaw"] = async () => Buffer.from("%PDF-test");
        async download(): Promise<DownloadedMediaLike | null> {
            return this.downloadResult;
        }
        on(event: string, handler: (...a: unknown[]) => void): unknown {
            const list = this.listeners.get(event) ?? [];
            list.push(handler);
            this.listeners.set(event, list);
            return this;
        }
        emit(event: string, ...args: unknown[]): void {
            for (const h of this.listeners.get(event) ?? []) h(...args);
        }
        /** The channel's batch window; `deliver` waits it out before returning. */
        quietMs = 0;
        /** Set by the harness; resolves once the batch has been handed over. */
        settled?: () => Promise<void>;

        async deliver(msg: IncomingLike): Promise<void> {
            await this.messageHandler?.(msg);
            // Batched submits land on a timer, not on the handler's return.
            // Wait for the batch to actually flush rather than for a guessed
            // duration — a fixed sleep is a coin flip on a loaded machine.
            await new Promise((resolve) => setTimeout(resolve, this.quietMs + 5));
            await this.settled?.();
        }
    }

    interface Harness {
        channel: WeChatChannel;
        ctx: ChannelContext;
        broker: ChannelBindBroker;
        bot: FakeBot;
        submitted: ChannelInboundMessage[];
        /** The storage adapter handed to the SDK; set once start() runs. */
        factoryOpts?: WeChatBotFactoryOptions;
        /**
         * Resolves once at least `count` messages have been submitted, or
         * after a deadline. The batch hand-over is timer-driven, so a test
         * that asserts on `submitted` has to wait for the flush rather than
         * for a guessed delay.
         */
        waitForSubmits: (count: number) => Promise<void>;
    }

    function harness(
        opts: {
            credentials?: boolean;
            peer?: string;
            listPeers?: string[];
            logger?: Logger;
            store?: ChannelConfigStore;
        } = {},
    ): Harness {
        const bot = new FakeBot();
        const broker = new ChannelBindBroker();
        const submitted: ChannelInboundMessage[] = [];
        const h = {} as Harness;
        const channel = new WeChatChannel({
            broker,
            host: builtinChannelHost,
            resolveRoute: () =>
                opts.peer === undefined
                    ? undefined
                    : { channelId: "wechat", peerId: opts.peer, chatId: opts.peer },
            createBot: (o: WeChatBotFactoryOptions) => {
                h.factoryOpts = o;
                return bot;
            },
            listPeers: (_channelId: string) => opts.listPeers ?? [],
            mergeWindowMs: 0,
        });
        const ctx: ChannelContext = {
            channelId: "wechat",
            logger: opts.logger ?? silentLogger(),
            config:
                opts.store ?? memoryStore(opts.credentials ? { credentials: { token: "t" } } : {}),
            ingress: {
                submit: async (msg) => {
                    submitted.push(msg);
                    return { sessionId: "s1" };
                },
            },
        };
        const waitForSubmits = async (count: number): Promise<void> => {
            const deadline = Date.now() + 5_000;
            while (submitted.length < count && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
        };
        // `deliver` waits for the batch it joined to be handed over. The
        // hand-over is timer-driven, so wait until the submit count stops
        // moving — a batch that legitimately yields no submit (a dropped
        // message) must not stall the test.
        bot.settled = async () => {
            const deadline = Date.now() + 5_000;
            let previous = -1;
            let stable = 0;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
                if (submitted.length === previous) {
                    if (++stable >= 2) return;
                } else {
                    stable = 0;
                    previous = submitted.length;
                }
            }
        };
        return Object.assign(h, { channel, ctx, broker, bot, submitted, waitForSubmits });
    }

    function replyFrame(text: string, session = "s1"): ServerPush {
        return {
            method: PushMethods.Event,
            workspace: "im://wechat/u1/u1",
            session,
            params: {
                event: {
                    type: "message_end",
                    message: { role: "assistant", content: [{ type: "text", text }] },
                },
            },
        } as unknown as ServerPush;
    }

    describe("WeChatChannel.start", () => {
        it("returns a handle without awaiting login", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            assert.ok(handle);
            // No credentials: must not attempt login, must idle in unbound.
            assert.equal(h.bot.loginCalls, 0);
            assert.equal(h.broker.status("wechat").state, "unbound");
        });

        it("auto-reconnects in the background when credentials exist", async () => {
            const h = harness({ credentials: true });
            await h.channel.start(h.ctx);
            assert.equal(h.broker.status("wechat").state, "connecting");
            // Login is fire-and-forget; drain the microtask queue to observe it.
            await new Promise((r) => setImmediate(r));
            assert.equal(h.bot.loginCalls, 1);
            assert.equal(h.bot.startCalls, 1);
        });

        /**
         * SDK 2.4 applies constructor loginCallbacks to every login (including
         * automatic re-login after session expiry); explicit login() passes the
         * same callbacks too.
         */
        it("passes QR callbacks to the constructor and login()", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            await handle.login?.();

            const ctorCallbacks = h.factoryOpts?.loginCallbacks;
            assert.ok(
                ctorCallbacks,
                "constructor received no callbacks — auto re-login would stall",
            );
            assert.equal(typeof ctorCallbacks.onQrUrl, "function");
            assert.equal(typeof ctorCallbacks.onVerifyCode, "function");
            assert.equal(h.factoryOpts?.signal.aborted, false);
            assert.equal(h.factoryOpts?.autoRelogin, false);
            assert.equal(h.bot.loginCallbacks.length, 1);
            const callbacks = h.bot.loginCallbacks[0];
            assert.ok(callbacks, "login() received no callbacks — QR would never surface");
            assert.equal(typeof callbacks.onQrUrl, "function");
            assert.equal(typeof callbacks.onVerifyCode, "function");
        });

        it("publishes the QR url through the broker", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            await handle.login?.();

            const callbacks = h.bot.loginCallbacks[0];
            assert.ok(callbacks);
            callbacks.onQrUrl("https://qr.example/xyz");

            const status = h.broker.status("wechat");
            assert.equal(status.state, "awaiting_scan");
            assert.equal(status.qrUrl, "https://qr.example/xyz");
        });

        it("routes onVerifyCode to the broker so the client can answer", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            await handle.login?.();

            const callbacks = h.bot.loginCallbacks[0];
            assert.ok(callbacks);
            const pending = callbacks.onVerifyCode(false);

            const requestId = h.broker.status("wechat").requestId;
            assert.ok(requestId, "no requestId published — client cannot submit a code");
            assert.equal(h.broker.submitVerifyCode(requestId, "123456"), true);
            assert.equal(await pending, "123456");
        });

        it("identifies SDK poll diagnostics without logging raw error messages", async () => {
            const errors: string[] = [];
            const logger: Logger = {
                ...silentLogger(),
                error: (msg) => errors.push(msg),
                child: () => logger,
            };
            const h = harness({ logger });
            const handle = await h.channel.start(h.ctx);
            const sdk = h.factoryOpts?.logger;
            assert.ok(sdk);
            sdk.child("poller").error("Poll error: private upstream details");
            h.bot.emit(
                "error",
                Object.assign(new Error("private upstream details"), { name: "TransportError" }),
            );
            assert.deepEqual(errors, ["WeChat long poll failed", "WeChat SDK error: transport"]);
            assert.equal(h.broker.status("wechat").message, "WeChat connection error (transport)");
            await handle.close();
        });

        it("maps bot error events onto broker error state", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.emit("error", new Error("poll exploded"));
            const status = h.broker.status("wechat");
            assert.equal(status.state, "error");
            assert.equal(status.message, "WeChat connection error (send_failed)");
        });

        // The SDK poller retries network errors forever but emits nothing when a
        // poll succeeds again; SDK 2.4's poll:success is the official recovery signal.
        it("recovers from a poll error to connected on poll:success", async () => {
            const h = harness({ credentials: true });
            await h.channel.start(h.ctx);
            h.bot.emit("poll:start");
            h.bot.emit("error", new Error("Network error: fetch failed"));
            assert.equal(h.broker.status("wechat").state, "error");

            h.bot.emit("poll:success");
            assert.equal(h.broker.status("wechat").state, "connected");
        });

        it("recovers from a poll error to connected on an inbound message", async () => {
            const h = harness({ credentials: true });
            await h.channel.start(h.ctx);
            h.bot.emit("error", new Error("Network error: fetch failed"));
            await h.bot.deliver({
                userId: "u1",
                text: "hi",
                raw: { message_id: 1, create_time_ms: 1 },
            });
            assert.equal(h.broker.status("wechat").state, "connected");
        });

        it("a poll success does not override a bind in progress", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            await handle.login?.();
            h.bot.loginCallbacks[0]?.onQrUrl("https://qr.example/xyz");

            h.bot.emit("poll:success");
            assert.equal(h.broker.status("wechat").state, "awaiting_scan");
        });

        it("clears delivery binding, persisted credentials, and forces re-login on session:expired", async () => {
            const store = memoryStore({
                credentials: { token: "stale" },
                cursor: "cur-1",
                context_tokens: { u1: "ctx-1" },
                typing_tickets: { u1: "tik-1" },
            });
            const h = harness({ store });
            const handle = await h.channel.start(h.ctx);
            await new Promise((r) => setImmediate(r));
            h.bot.emit("poll:start");
            assert.equal(handle.getDeliveryBinding?.(), "test-binding");
            assert.equal(h.broker.status("wechat").state, "connected");

            h.bot.emit("session:expired");
            assert.equal(handle.getDeliveryBinding?.(), undefined);
            assert.equal(h.broker.status("wechat").state, "unbound");
            await new Promise((r) => setImmediate(r));
            assert.equal(store.get(CREDENTIALS_KEY), undefined);
            assert.equal(store.get("cursor"), undefined);
            assert.equal(store.get("context_tokens"), undefined);
            assert.equal(store.get("typing_tickets"), undefined);

            await handle.login?.();
            assert.equal(h.bot.loginForces.at(-1), true);
            await handle.close();
        });

        it("recovers pending inbound quotes on poll:start after binding is populated", async () => {
            const home = mkdtempSync(join(tmpdir(), "taco-wechat-recover-binding-"));
            try {
                const store = new FileChannelConfigStore("wechat", {}, home);
                await store.set(CREDENTIALS_KEY, {
                    accountId: "account-a",
                    baseUrl: "https://ilink.example",
                    token: "token-a",
                });
                const originalTime = 1_800_000_000_000;
                const originalId = "7532836994416316296";
                const first = harness({ credentials: true, store });
                const firstHandle = await first.channel.start(first.ctx);
                await new Promise((r) => setImmediate(r));
                await first.bot.deliver({
                    userId: "u1",
                    text: "recoverable original",
                    messageId: originalId,
                    raw: { message_id: originalId, create_time_ms: originalTime },
                });
                await firstHandle.close();

                const reopened = new FileChannelConfigStore("wechat", {}, home);
                const second = harness({ credentials: true, store: reopened });
                let recoverCalls = 0;
                second.ctx.ingress.recoverPrepared = async (_format, prepare, ready) => {
                    recoverCalls++;
                    const message = await prepare({
                        userId: "u1",
                        text: "replayed quote",
                        messageId: "q-replay",
                        raw: {
                            message_id: "q-replay",
                            create_time_ms: originalTime + 1_000,
                            item_list: [
                                {
                                    type: 1,
                                    ref_msg: {
                                        svr_id: originalId,
                                        message_item: { type: 0, msg_id: originalId },
                                    },
                                },
                            ],
                        },
                    });
                    if (message) ready(message);
                };
                const secondHandle = await second.channel.start(second.ctx);
                // Must NOT run before login/poll:start when binding.value is still undefined.
                assert.equal(recoverCalls, 0);
                second.bot.emit("poll:start");
                await new Promise((r) => setTimeout(r, 30));
                assert.equal(recoverCalls, 1);
                assert.match(
                    second.submitted[0]?.text ?? "",
                    /<quote kind="text">recoverable original<\/quote>/,
                );
                await secondHandle.close();
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        });
    });

    describe("WeChatChannel media", () => {
        useTempTacoHome("wechat-media");
        it("keeps each wire quote once, after caption cleanup, and marks only staged bytes", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            const cdn = { encrypt_query_param: "q", aes_key: "k" };
            h.bot.downloadResult = { data: Buffer.from("image"), type: "image" };
            h.bot.downloadRaw = async (media, key) => {
                assert.deepEqual(media, cdn);
                assert.equal(key, "override");
                return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
            };
            await h.bot.deliver({
                userId: "u",
                text: "inspect\n[image]",
                images: [{}],
                quotedMessage: { type: "image", title: "duplicate" },
                raw: {
                    message_id: 42,
                    create_time_ms: 1,
                    item_list: [
                        {
                            type: 1,
                            ref_msg: {
                                message_item: {
                                    type: 1,
                                    text_item: { text: "https://quoted.example/" },
                                },
                            },
                        },
                        {
                            type: 1,
                            ref_msg: {
                                message_item: {
                                    type: 2,
                                    image_item: { media: cdn, aeskey: "override" },
                                },
                            },
                        },
                    ],
                },
            });
            const msg = h.submitted[0];
            assert.match(msg.text, /^inspect\n\n<im_quotes count="2" source="channel">/);
            assert.match(msg.text, /https:\/\/quoted.example\//);
            assert.doesNotMatch(msg.text, /duplicate/);
            assert.equal(msg.media?.length, 2);
            const staged = await stageMedia(msg.media, "quotes");
            assert.equal(staged.ids?.length, 2);
            assert.match(
                withUndeliveredNote(msg.text, staged),
                /name="quoted-image.png" attached="1"/,
            );
            await handle.close();
        });

        it("uses the SDK's lossless messageId when present", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            await h.bot.deliver({
                userId: "u1",
                text: "hi",
                messageId: "7532836994416316296",
                raw: { message_id: 7532836994416316000, create_time_ms: 1 },
            });
            assert.equal(h.submitted[0]?.platformMessageId, "7532836994416316296");
        });

        it("uses SDK cached quotedMessage text for an ID-only ref_msg", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            await h.bot.deliver({
                userId: "u1",
                text: "这条说的是什么",
                quotedMessage: {
                    type: "text",
                    text: "SDK 缓存里的引用",
                    messageId: "svr-1",
                },
                raw: {
                    message_id: "2",
                    create_time_ms: 2,
                    item_list: [{ type: 1, ref_msg: { svr_id: "svr-1" } }],
                },
            });
            assert.match(
                h.submitted[0]?.text ?? "",
                /<quote kind="text">SDK 缓存里的引用<\/quote>/,
            );
        });

        it("recovers empty type=0 ref_msg from durable cache by msg_id or preserves unavailable placeholder", async () => {
            const h = harness({ credentials: true });
            const handle = await h.channel.start(h.ctx);
            await new Promise((resolve) => setImmediate(resolve));
            await h.bot.deliver({
                userId: "u1",
                text: "翻译一下这句话",
                messageId: "7532836994416316296",
                raw: { message_id: "7532836994416316296", create_time_ms: 1795968292723 },
            });
            // Now quote it with a type=0 shell carrying string msg_id and no text_item/title.
            await h.bot.deliver({
                userId: "u1",
                text: "这句话你能看到吗",
                quotedMessage: { type: "text" },
                raw: {
                    message_id: 7532838222181422000,
                    create_time_ms: 1795968585411,
                    item_list: [
                        {
                            type: 1,
                            ref_msg: {
                                message_item: {
                                    type: 0,
                                    msg_id: "7532836994416316296",
                                    create_time_ms: 1795968291000,
                                } as unknown as NonNullable<
                                    NonNullable<IncomingLike["raw"]["item_list"]>[number]["ref_msg"]
                                >["message_item"],
                            },
                        },
                    ],
                },
            });
            // And quote an uncached historical message (msg_id="0", old timestamp): keep placeholder.
            await h.bot.deliver({
                userId: "u1",
                text: "再看一条旧的",
                quotedMessage: { type: "text" },
                raw: {
                    message_id: 7532838222181423000,
                    create_time_ms: 1795968600000,
                    item_list: [
                        {
                            type: 1,
                            ref_msg: {
                                message_item: {
                                    type: 0,
                                    msg_id: "0",
                                    create_time_ms: 1793682558000,
                                } as unknown as NonNullable<
                                    NonNullable<IncomingLike["raw"]["item_list"]>[number]["ref_msg"]
                                >["message_item"],
                            },
                        },
                    ],
                },
            });
            assert.equal(h.submitted.length, 3);
            assert.match(
                h.submitted[1].text,
                /^这句话你能看到吗\n\n<im_quotes count="1" source="channel">\n<quote kind="text">翻译一下这句话<\/quote>\n<\/im_quotes>$/,
            );
            assert.match(
                h.submitted[2].text,
                /^再看一条旧的\n\n<im_quotes count="1" source="channel">\n<quote kind="text"\/>\n<\/im_quotes>$/,
            );
            await handle.close();
        });

        it("downloads an inbound image and submits it as media", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = { data: Buffer.from("PNGBYTES"), type: "image" };
            await h.bot.deliver({
                userId: "u1",
                text: "[image]",
                images: [{}],
                raw: { message_id: 9, create_time_ms: 1_700_000_000_009 },
            });
            assert.equal(h.submitted.length, 1);
            const msg = h.submitted[0];
            assert.equal(msg.kind, "media");
            // The placeholder text would only be noise the model reads past.
            assert.equal(msg.text, "");
            assert.equal(msg.media?.[0].kind, "image");
            assert.equal(msg.media?.[0].source.kind, "base64");
        });

        it("drops the media url the SDK puts in a media message's text", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = { data: Buffer.from("PNGBYTES"), type: "image" };
            // The SDK derives the text of an image item from its CDN url, so
            // an image-only message arrives carrying that url.
            await h.bot.deliver({
                userId: "u1",
                text: "https://mmunion.qpic.cn/abc123/0",
                images: [{}],
                raw: { message_id: 12, create_time_ms: 1_700_000_000_012 },
            });
            // The url is not something the sender wrote; it is the media.
            assert.equal(h.submitted[0]?.text, "");
            assert.equal(h.submitted[0]?.media?.length, 1);
        });

        it("keeps the caption that sits beside the media url", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = { data: Buffer.from("PNGBYTES"), type: "image" };
            // The SDK joins the message's items: caption, then the media url.
            await h.bot.deliver({
                userId: "u1",
                text: "what does this chart say?\nhttps://mmunion.qpic.cn/abc123/0",
                images: [{}],
                raw: { message_id: 13, create_time_ms: 1_700_000_000_013 },
            });
            assert.equal(h.submitted[0]?.text, "what does this chart say?");
            assert.equal(h.submitted[0]?.media?.length, 1);
        });

        it("drops the file name of a media item the downloader skipped", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = { data: Buffer.from("PNGBYTES"), type: "image" };
            // One message can carry several items, but download() returns the
            // first media only — the SDK's text still names the file it did
            // not deliver, so that line must go too.
            await h.bot.deliver({
                userId: "u1",
                text: "https://mmunion.qpic.cn/abc123/0\nreport.pdf",
                images: [{}],
                files: [{ fileName: "report.pdf" }],
                raw: { message_id: 14, create_time_ms: 1_700_000_000_014 },
            });
            assert.equal(h.submitted[0]?.text, "");
            assert.equal(h.submitted[0]?.media?.length, 1);
        });

        it("keeps a real caption on a media message", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = { data: Buffer.from("PNGBYTES"), type: "image" };
            await h.bot.deliver({
                userId: "u1",
                text: "what does this chart say?",
                images: [{}],
                raw: { message_id: 10, create_time_ms: 1_700_000_000_010 },
            });
            // Words the sender wrote are content, not a placeholder.
            assert.equal(h.submitted[0]?.text, "what does this chart say?");
            assert.equal(h.submitted[0]?.media?.length, 1);
        });

        it("drops a caption that only repeats the file name", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = {
                data: Buffer.from("%PDF-1.7"),
                type: "file",
                fileName: "report.pdf",
            };
            await h.bot.deliver({
                userId: "u1",
                text: "report.pdf",
                files: [{}],
                raw: { message_id: 11, create_time_ms: 1_700_000_000_011 },
            });
            assert.equal(h.submitted[0]?.text, "");
            assert.equal(h.submitted[0]?.media?.[0].name, "report.pdf");
        });

        it("keeps the platform file name when it submits a file", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = {
                data: Buffer.from("%PDF-1.7"),
                type: "file",
                fileName: "report.pdf",
            };
            await h.bot.deliver({
                userId: "u1",
                text: "report.pdf",
                files: [{}],
                raw: { message_id: 10, create_time_ms: 1_700_000_000_010 },
            });
            assert.equal(h.submitted.length, 1);
            assert.equal(h.submitted[0].media?.[0].kind, "file");
            assert.equal(h.submitted[0].media?.[0].name, "report.pdf");
        });

        it("submits a picture and the words sent with it as one prompt", async () => {
            // The platform delivers them as two messages, and the poller does
            // not wait for one batch before emitting the next. One prompt per
            // message starts a run on whichever arrives first and demotes the
            // other to a follow-up the model only sees after answering.
            const h = harness();
            await h.channel.start(h.ctx);
            let release: () => void = () => {};
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            h.bot.download = async () => {
                await gate;
                return { data: Buffer.from("PNGBYTES"), type: "image" };
            };
            const image = h.bot.deliver({
                userId: "u1",
                text: "[image]",
                images: [{}],
                raw: { message_id: 20, create_time_ms: 1_700_000_000_020 },
            });
            const caption = h.bot.deliver({
                userId: "u1",
                text: "what is in the picture",
                raw: { message_id: 21, create_time_ms: 1_700_000_000_021 },
            });
            release();
            await Promise.all([image, caption]);
            await h.waitForSubmits(1);
            assert.equal(h.submitted.length, 1, "one prompt, not two messages");
            const msg = h.submitted[0];
            assert.equal(msg.text, "what is in the picture");
            assert.equal(msg.kind, "media");
            assert.equal(msg.media?.[0].kind, "image");
        });

        it("keeps a caption that arrives during a slow download in the same batch", async () => {
            // A large file takes a while to download, and the platform
            // delivers the caption that belongs to it only after the download
            // finishes. A batch that closed on a timer would leave that
            // caption to start a second turn.
            const h = harness();
            await h.channel.start(h.ctx);
            let release: () => void = () => {};
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            h.bot.download = async () => {
                await gate;
                return { data: Buffer.from("PNGBYTES"), type: "image" };
            };
            const image = h.bot.deliver({
                userId: "u1",
                text: "[image]",
                images: [{}],
                raw: { message_id: 30, create_time_ms: 1_700_000_000_030 },
            });
            // Let the batch's window lapse while the download is still
            // running — that is when a timer-driven close would drop the
            // batch and strand the caption in a second one.
            await new Promise((resolve) => setTimeout(resolve, 20));
            const caption = h.bot.deliver({
                userId: "u1",
                text: "what is in the picture",
                raw: { message_id: 31, create_time_ms: 1_700_000_000_031 },
            });
            release();
            await Promise.all([image, caption]);
            await h.waitForSubmits(1);
            assert.equal(h.submitted.length, 1, "one prompt, not two turns");
            assert.equal(h.submitted[0].text, "what is in the picture");
            assert.equal(h.submitted[0].kind, "media");
        });

        it("keeps different senders in one group as separate prompts", async () => {
            // The group shares a session, but two people writing are two turns;
            // merging them would make the agent answer both as one message.
            const h = harness();
            await h.channel.start(h.ctx);
            h.bot.downloadResult = { data: Buffer.from("PNGBYTES"), type: "image" };
            await h.bot.deliver({
                userId: "u1",
                text: "[image]",
                images: [{}],
                raw: { message_id: 22, group_id: "g1", create_time_ms: 1_700_000_000_022 },
            });
            await h.bot.deliver({
                userId: "u2",
                text: "hello",
                raw: { message_id: 23, group_id: "g1", create_time_ms: 1_700_000_000_023 },
            });
            assert.deepEqual(
                h.submitted.map((m) => m.peerId),
                ["u1", "u2"],
            );
        });

        it("drops a media message whose download fails", async () => {
            const warns: string[] = [];
            const logger: Logger = {
                debug: () => {},
                info: () => {},
                warn: (msg) => warns.push(msg),
                error: () => {},
                child: () => logger,
            };
            const h = harness({ logger });
            await h.channel.start(h.ctx);
            h.bot.download = async () => {
                throw new Error("expired");
            };
            await h.bot.deliver({
                userId: "u1",
                text: "[image]",
                images: [{}],
                raw: { message_id: 11, create_time_ms: 1_700_000_000_011 },
            });
            assert.equal(h.submitted.length, 0);
            assert.match(warns.join("\n"), /11/);
            assert.equal(warns.join("\n").includes("u1"), false);
        });
    });

    describe("WeChatChannel inbound", () => {
        // One harness, four shapes of `raw.group_id` — it is the chat id, so a
        // group shares one session while a 1:1 falls back to the peer's own id.
        it("routes by raw.group_id: the group id for a group, the peer's own id for 1:1", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            await h.bot.deliver({
                userId: "u1",
                text: "hi",
                raw: { message_id: 7, create_time_ms: 1_700_000_000_007 },
            });
            await h.bot.deliver({
                userId: "u1",
                text: "hi",
                raw: { group_id: "g9", message_id: 8, create_time_ms: 1_700_000_000_008 },
            });
            // Regression guard: iLink sends group_id as "" (not undefined) for 1:1
            // chats. `??` lets "" through, and an empty chatId builds a workspace key
            // parseImCwd cannot parse — the session gets created but replies are
            // silently dropped because no peer resolves for it.
            await h.bot.deliver({
                userId: "u1",
                text: "a",
                raw: { group_id: "", message_id: 1, create_time_ms: 1_700_000_000_001 },
            });
            await h.bot.deliver({
                userId: "u2",
                text: "b",
                raw: { group_id: "   ", message_id: 2, create_time_ms: 1_700_000_000_002 },
            });

            assert.equal(h.submitted.length, 4);
            assert.equal(h.submitted[0].peerId, "u1");
            assert.equal(h.submitted[0].chatId, "u1");
            assert.equal(h.submitted[0].platformMessageId, "7");
            assert.equal(h.submitted[0].text, "hi");
            assert.equal(h.submitted[1].peerId, "u1");
            assert.equal(h.submitted[1].chatId, "g9");
            assert.equal(h.submitted[2].chatId, "u1");
            assert.equal(h.submitted[3].chatId, "u2");
        });

        /**
         * Regression guard: the platform ID chain walks SDK `messageId` →
         * `message_id` → `client_id` → `seq` → `create_time_ms`, so we exercise
         * each later step by omitting the fields ahead of it.
         */
        it("falls back through client_id, seq, create_time_ms when message_id is absent", async () => {
            const h = harness();
            await h.channel.start(h.ctx);
            await h.bot.deliver({
                userId: "u1",
                text: "client_id wins",
                raw: {
                    group_id: "g1",
                    client_id: "c-42",
                    create_time_ms: 1_700_000_000_001,
                } as never,
            });
            await h.bot.deliver({
                userId: "u1",
                text: "seq wins",
                raw: { group_id: "g1", seq: 17, create_time_ms: 1_700_000_000_002 } as never,
            });
            await h.bot.deliver({
                userId: "u1",
                text: "create_time_ms wins",
                raw: { group_id: "g1", create_time_ms: 1_700_000_000_003 } as never,
            });
            assert.equal(h.submitted[0].platformMessageId, "c-42");
            assert.equal(h.submitted[1].platformMessageId, "17");
            assert.equal(h.submitted[2].platformMessageId, "u1-g1-1700000000003");
        });
    });

    describe("WeChatChannel durable quote index", () => {
        async function startBound(
            opts: { store?: ChannelConfigStore; logger?: Logger } = {},
        ): Promise<{ h: Harness; handle: Awaited<ReturnType<WeChatChannel["start"]>> }> {
            const h = harness({ credentials: true, ...opts });
            const handle = await h.channel.start(h.ctx);
            await new Promise((resolve) => setImmediate(resolve));
            return { h, handle };
        }

        function idOnlyQuote(
            text: string,
            messageId: string,
            createTimeMs: number,
            refId: string,
            refTimeMs: number,
            sdk?: { messageId: string; text: string },
        ): IncomingLike {
            return {
                userId: "u1",
                text,
                messageId,
                ...(sdk ? { quotedMessage: { type: "text", ...sdk } } : {}),
                raw: {
                    message_id: messageId,
                    create_time_ms: createTimeMs,
                    item_list: [
                        {
                            type: 1,
                            ref_msg: {
                                svr_id: refId,
                                message_item: { type: 0, msg_id: refId, create_time_ms: refTimeMs },
                            },
                        },
                    ],
                } as unknown as IncomingLike["raw"],
            };
        }

        it("recovers inbound and outbound text after a real store restart", async () => {
            const home = mkdtempSync(join(tmpdir(), "taco-wechat-quote-restart-"));
            const originalTime = 1_800_000_000_000;
            const originalId = "7532836994416316296";
            try {
                const store = new FileChannelConfigStore("wechat", {}, home);
                await store.set(CREDENTIALS_KEY, {
                    accountId: "account-a",
                    baseUrl: "https://ilink.example",
                    token: "token-a",
                });
                const first = await startBound({ store });
                await first.h.bot.deliver({
                    userId: "u1",
                    text: "persisted original",
                    messageId: originalId,
                    raw: { message_id: originalId, create_time_ms: originalTime },
                });
                first.h.bot.isRunning = true;
                await first.handle.sendText?.(
                    { channelId: "wechat", peerId: "u1", chatId: "u1" },
                    "persisted outbound",
                );
                await first.handle.close();

                const reopened = new FileChannelConfigStore("wechat", {}, home);
                assert.equal(reopened.get("wechatQuoteIndex"), undefined);
                const auxFile = join(home, "channels", "wechat.quote-index.json");
                assert.equal(existsSync(auxFile), true);

                const second = await startBound({ store: reopened });
                await second.h.bot.deliver(
                    idOnlyQuote("quote by id", "q1", originalTime + 100_000, originalId, 1),
                );
                await second.h.bot.deliver(
                    idOnlyQuote("quote by time", "q2", originalTime + 200_000, "0", originalTime),
                );
                await second.h.bot.deliver(
                    idOnlyQuote("quote outbound", "q3", originalTime + 300_000, "sent-1", 1),
                );

                assert.match(
                    second.h.submitted[0]?.text ?? "",
                    /<quote kind="text">persisted original<\/quote>/,
                );
                assert.match(
                    second.h.submitted[1]?.text ?? "",
                    /<quote kind="text">persisted original<\/quote>/,
                );
                assert.match(
                    second.h.submitted[2]?.text ?? "",
                    /<quote kind="text">persisted outbound<\/quote>/,
                );
                await second.handle.logout?.();
                assert.equal(reopened.get("wechatQuoteIndex"), undefined);
                assert.equal(reopened.aux?.("quote-index").read(), undefined);
                assert.equal(existsSync(auxFile), false);
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        });

        it("keeps lookup visible synchronously while persistence is in flight", async () => {
            let releaseWrite!: () => void;
            let markWriteStarted!: () => void;
            const writeGate = new Promise<void>((resolve) => {
                releaseWrite = resolve;
            });
            const writeStarted = new Promise<void>((resolve) => {
                markWriteStarted = resolve;
            });
            const base = memoryStore({ credentials: { token: "t" } });
            const store: ChannelConfigStore = {
                ...base,
                aux: () => ({
                    read: () => undefined,
                    write: async () => {
                        markWriteStarted();
                        await writeGate;
                    },
                    clear: async () => {},
                }),
            };
            const { h, handle } = await startBound({ store });
            const time = 1_800_000_050_000;
            const firstDeliver = h.bot.deliver({
                userId: "u1",
                text: "in-flight original",
                messageId: "m-flight",
                raw: { message_id: "m-flight", create_time_ms: time },
            });
            await writeStarted;
            // Start the second delivery while the first disk write is still blocked.
            // Its quote lookup runs before awaiting its own persistence flush.
            const secondDeliver = h.bot.deliver(
                idOnlyQuote("quote while writing", "q-flight", time + 1_000, "m-flight", 1),
            );
            await new Promise((r) => setImmediate(r));
            releaseWrite();
            await Promise.all([firstDeliver, secondDeliver]);
            await new Promise((r) => setTimeout(r, 30));
            const combined = h.submitted.map((m) => m.text).join("\n");
            assert.match(combined, /<quote kind="text">in-flight original<\/quote>/);
            await handle.close();
        });

        it("extracts partial_text when recovering a quote from durable cache", async () => {
            const home = mkdtempSync(join(tmpdir(), "taco-wechat-partial-quote-"));
            const originalTime = 1_800_000_060_000;
            const originalId = "7532836994416316999";
            try {
                const store = new FileChannelConfigStore("wechat", {}, home);
                await store.set(CREDENTIALS_KEY, {
                    accountId: "account-a",
                    baseUrl: "https://ilink.example",
                    token: "token-a",
                });
                const first = await startBound({ store });
                await first.h.bot.deliver({
                    userId: "u1",
                    text: "prefix alpha target beta suffix",
                    messageId: originalId,
                    raw: { message_id: originalId, create_time_ms: originalTime },
                });
                await first.handle.close();

                const snippet = "alpha target beta";
                const md5 = createHash("md5").update(snippet, "utf8").digest("hex");
                const reopened = new FileChannelConfigStore("wechat", {}, home);
                const second = await startBound({ store: reopened });
                await second.h.bot.deliver({
                    userId: "u1",
                    text: "reply to partial",
                    messageId: "q-partial",
                    raw: {
                        message_id: "q-partial",
                        create_time_ms: originalTime + 1_000,
                        item_list: [
                            {
                                type: 1,
                                ref_msg: {
                                    svr_id: originalId,
                                    partial_text: {
                                        start: "alpha",
                                        end: "beta",
                                        startindex: 0,
                                        endindex: 0,
                                        quotemd5: md5,
                                    },
                                    message_item: { type: 0, msg_id: originalId },
                                },
                            },
                        ],
                    } as unknown as IncomingLike["raw"],
                });
                assert.match(
                    second.h.submitted[0]?.text ?? "",
                    /<quote kind="text">alpha target beta<\/quote>/,
                );
                await second.handle.close();
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        });

        it("truncates persisted quote index entries to 4096 characters", async () => {
            const home = mkdtempSync(join(tmpdir(), "taco-wechat-quote-cap-"));
            try {
                const store = new FileChannelConfigStore("wechat", {}, home);
                await store.set(CREDENTIALS_KEY, {
                    accountId: "account-a",
                    baseUrl: "https://ilink.example",
                    token: "token-a",
                });
                const { h, handle } = await startBound({ store });
                const longText = "x".repeat(5_000);
                await h.bot.deliver({
                    userId: "u1",
                    text: longText,
                    messageId: "m-long",
                    raw: { message_id: "m-long", create_time_ms: 1_800_000_070_000 },
                });
                await handle.close();

                const raw = JSON.parse(
                    readFileSync(join(home, "channels", "wechat.quote-index.json"), "utf8"),
                ) as { version: number; entries: Array<{ text: string }> };
                assert.equal(raw.entries.length, 1);
                assert.equal(raw.entries[0]?.text.length, 4_096);
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        });

        it("keeps @wechatbot/wechatbot version consistent across manifests", () => {
            const sidecarPkg = JSON.parse(
                readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
            ) as { optionalDependencies: Record<string, string> };
            const channelsPkg = JSON.parse(
                readFileSync(
                    new URL("../../../builtin-channels/package.json", import.meta.url),
                    "utf8",
                ),
            ) as { optionalDependencies: Record<string, string> };
            const expected = wechatChannelManifest.optionalSdk?.version;
            assert.ok(expected);
            assert.equal(sidecarPkg.optionalDependencies["@wechatbot/wechatbot"], expected);
            assert.equal(channelsPkg.optionalDependencies["@wechatbot/wechatbot"], expected);
        });

        it("fails closed on ambiguous timestamps and never logs candidate text", async () => {
            const infos: string[] = [];
            const logger: Logger = {
                ...silentLogger(),
                info: (msg) => infos.push(msg),
                child: () => logger,
            };
            const { h, handle } = await startBound({ logger });
            const time = 1_800_000_100_000;
            for (const [id, text] of [
                ["a", "first private candidate"],
                ["b", "second private candidate"],
            ] as const) {
                await h.bot.deliver({
                    userId: "u1",
                    text,
                    messageId: id,
                    raw: { message_id: id, create_time_ms: time },
                });
            }
            await h.bot.deliver(idOnlyQuote("ambiguous", "q", time + 20_000, "0", time));

            assert.match(h.submitted[2]?.text ?? "", /<quote kind="text"\/>/);
            const logs = infos.join("\n");
            assert.match(logs, /candidates=2/);
            assert.equal(logs.includes("private candidate"), false);
            await handle.close();
        });

        it("does not fall back to time after a nonzero ID miss", async () => {
            const { h, handle } = await startBound();
            const time = 1_800_000_200_000;
            await h.bot.deliver({
                userId: "u1",
                text: "known id body",
                messageId: "known-id",
                raw: { message_id: "known-id", create_time_ms: time },
            });
            await h.bot.deliver(idOnlyQuote("wrong id", "q", time + 20_000, "other-id", time));

            assert.match(h.submitted[1]?.text ?? "", /<quote kind="text"\/>/);
            await handle.close();
        });

        it("rejects SDK text whose ID conflicts with the reference", async () => {
            const { h, handle } = await startBound();
            const time = 1_800_000_300_000;
            await h.bot.deliver({
                userId: "u1",
                text: "durable correct body",
                messageId: "right-id",
                raw: { message_id: "right-id", create_time_ms: time },
            });
            await h.bot.deliver(
                idOnlyQuote("conflicting sdk", "q", time + 20_000, "right-id", time, {
                    messageId: "wrong-id",
                    text: "wrong SDK body",
                }),
            );

            assert.match(
                h.submitted[1]?.text ?? "",
                /<quote kind="text">durable correct body<\/quote>/,
            );
            assert.doesNotMatch(h.submitted[1]?.text ?? "", /wrong SDK body/);
            await handle.close();
        });

        it("does not recover text after the delivery binding changes", async () => {
            const home = mkdtempSync(join(tmpdir(), "taco-wechat-quote-binding-"));
            try {
                const store = new FileChannelConfigStore("wechat", {}, home);
                await store.set(CREDENTIALS_KEY, {
                    accountId: "account-a",
                    baseUrl: "https://ilink.example",
                    token: "token-a",
                });
                const first = await startBound({ store });
                await first.h.bot.deliver({
                    userId: "u1",
                    text: "old account body",
                    messageId: "old-id",
                    raw: { message_id: "old-id", create_time_ms: 1_800_000_400_000 },
                });
                await first.handle.close();
                await store.set(CREDENTIALS_KEY, {
                    accountId: "account-b",
                    baseUrl: "https://ilink.example",
                    token: "token-b",
                });

                const second = await startBound({ store });
                await second.h.bot.deliver(
                    idOnlyQuote("cross binding", "q", 1_800_000_500_000, "old-id", 1),
                );
                assert.match(second.h.submitted[0]?.text ?? "", /<quote kind="text"\/>/);
                await second.handle.close();
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        });
    });

    describe("WeChatChannel outbound", () => {
        it("declares the same conservative attachment size cap as WeCom", () => {
            assert.equal(wechatChannelManifest.capabilities.maxAttachmentBytes, 48 * 1024 * 1024);
        });

        it("sends a published artifact as a file to the original peer", async () => {
            const h = harness({ peer: "u1" });
            const handle = await h.channel.start(h.ctx);
            h.bot.isRunning = true;
            const file = { fileName: "report.zip", data: Buffer.from("contents") };

            assert.deepEqual(
                await handle.sendFile?.(
                    { channelId: "wechat", peerId: "u1", chatId: "u1" },
                    file,
                    () => true,
                ),
                { kind: "confirmed" },
            );
            assert.deepEqual(h.bot.sent, [
                { userId: "u1", file: file.data, fileName: "report.zip" },
            ]);
        });

        it("uses the existing outbound failure handling for attachment sends", async () => {
            const h = harness({ peer: "u1" });
            const handle = await h.channel.start(h.ctx);
            const route = { channelId: "wechat", peerId: "u1", chatId: "u1" };
            const file = { fileName: "report.txt", data: Buffer.from("contents") };

            assert.deepEqual(await handle.sendFile?.(route, file, () => true), {
                kind: "unavailable",
                code: "not_connected",
            });
            h.bot.isRunning = true;
            assert.deepEqual(await handle.sendFile?.(route, file, () => false), {
                kind: "permanentFailure",
                code: "revoked",
            });
            assert.deepEqual(h.bot.sent, []);
        });

        it("sends the assistant reply to the resolved peer", async () => {
            const h = harness({ peer: "u1" });
            const handle = await h.channel.start(h.ctx);
            await handle.push(replyFrame("the answer"));

            assert.deepEqual(h.bot.sent, [{ userId: "u1", text: "the answer" }]);
        });

        it("remembers sent messageId for quote fallback", async () => {
            const h = harness({ credentials: true, peer: "u1" });
            const handle = await h.channel.start(h.ctx);
            await new Promise((resolve) => setImmediate(resolve));
            h.bot.isRunning = true;
            await handle.sendText?.(
                { channelId: "wechat", peerId: "u1", chatId: "u1" },
                "bot reply",
            );
            await h.bot.deliver({
                userId: "u1",
                text: "quote the bot",
                raw: {
                    message_id: "q1",
                    create_time_ms: 1,
                    item_list: [
                        {
                            type: 1,
                            ref_msg: {
                                message_item: { type: 0, msg_id: "sent-1", create_time_ms: 1 },
                            },
                        },
                    ],
                } as unknown as IncomingLike["raw"],
            });
            assert.match(h.submitted[0]?.text ?? "", /<quote kind="text">bot reply<\/quote>/);
        });

        it("drops the reply when no peer can be resolved", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            await handle.push(replyFrame("the answer"));

            assert.deepEqual(h.bot.sent, []);
        });

        it("ignores frames carrying no assistant text", async () => {
            const h = harness({ peer: "u1" });
            const handle = await h.channel.start(h.ctx);
            await handle.push({
                method: PushMethods.ToolCallStart,
                workspace: "im://wechat/u1/u1",
                session: "s1",
                params: {},
            } as unknown as ServerPush);

            assert.deepEqual(h.bot.sent, []);
        });

        it("splits an over-long reply into multiple sends", async () => {
            const h = harness({ peer: "u1" });
            const handle = await h.channel.start(h.ctx);
            await handle.push(replyFrame("x".repeat(5000)));

            assert.ok(h.bot.sent.length > 1);
            for (const s of h.bot.sent) assert.ok((s.text?.length ?? 0) <= 2048);
        });

        it("broadcasts the interrupt notice to every peer on im.workspaces_invalidated", async () => {
            const h = harness({ listPeers: ["u1", "u2"] });
            const handle = await h.channel.start(h.ctx);
            await handle.push({
                method: PushMethods.ImWorkspacesInvalidated,
                workspace: "im://wechat/u1/c1",
                params: { channelId: "wechat", interruptedCount: 1 },
            } as unknown as ServerPush);

            const text = interruptNoticeText();
            assert.deepEqual(h.bot.sent, [
                { userId: "u1", text },
                { userId: "u2", text },
            ]);
        });

        it("broadcasts nothing on im.workspaces_invalidated when no peers are routed", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            await handle.push({
                method: PushMethods.ImWorkspacesInvalidated,
                workspace: "im://wechat/u1/c1",
                params: { channelId: "wechat" },
            } as unknown as ServerPush);

            assert.deepEqual(h.bot.sent, []);
        });

        describe("sendText", () => {
            const route = { channelId: "wechat", peerId: "u1", chatId: "u1" };

            it("confirms a send through the running bot", async () => {
                const h = harness();
                const handle = await h.channel.start(h.ctx);
                h.bot.isRunning = true;

                const result = await handle.sendText?.(route, "done");

                assert.deepEqual(result, { kind: "confirmed" });
                assert.deepEqual(h.bot.sent, [{ userId: "u1", text: "done" }]);
            });

            it("reports unavailable, without sending, while the bot is not running", async () => {
                const h = harness();
                const handle = await h.channel.start(h.ctx);
                h.bot.isRunning = false;

                const result = await handle.sendText?.(route, "done");

                assert.deepEqual(result, { kind: "unavailable", code: "not_connected" });
                assert.deepEqual(h.bot.sent, []);
            });

            it("logs a safe error code on a failed outbound text request", async () => {
                const warnings: string[] = [];
                const h = harness({
                    logger: { ...silentLogger(), warn: (msg) => warnings.push(msg) },
                });
                const handle = await h.channel.start(h.ctx);
                h.bot.isRunning = true;
                h.bot.sendError = Object.assign(new Error("private peer details"), {
                    code: "UND_ERR_SOCKET",
                });
                assert.deepEqual(await handle.sendText?.(route, "done"), {
                    kind: "retryable",
                    code: "und_err_socket",
                });
                assert.deepEqual(warnings, ["WeChat text send failed: und_err_socket"]);
                await handle.close();
            });

            it("classifies a send error instead of throwing", async () => {
                const h = harness();
                const handle = await h.channel.start(h.ctx);
                h.bot.isRunning = true;
                h.bot.sendError = Object.assign(new Error("boom"), { httpStatus: 503 });

                const result = await handle.sendText?.(route, "done");

                assert.equal(result?.kind, "retryable");
            });
        });

        it("close stops the bot and cancels pending binds", async () => {
            const h = harness();
            const handle = await h.channel.start(h.ctx);
            const pending = h.broker.requestVerifyCode("wechat", false);

            await handle.close();

            assert.equal(h.bot.stopCalls, 1);
            await assert.rejects(pending, /channel closing/);
        });
    });
});

describe("wecomChannel", () => {
    function silentLogger(): Logger {
        const l: Logger = {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
            child: () => l,
        };
        return l;
    }

    interface SentMessage {
        chatid: string;
        body: Parameters<WeComClientLike["sendMessage"]>[1];
    }

    class FakeClient extends EventEmitter implements WeComClientLike {
        connectCalls = 0;
        disconnectCalls = 0;
        readonly sent: SentMessage[] = [];
        /** Credentials this instance was constructed with — mirrors the real
         *  WSClient, which copies them once in its constructor. */
        constructor(readonly opts: WeComClientFactoryOptions) {
            super();
        }
        connect(): unknown {
            this.connectCalls += 1;
            return this;
        }
        disconnect(): void {
            this.disconnectCalls += 1;
        }
        /** When set, sendMessage rejects with it instead of recording. */
        sendError?: unknown;
        upload?: NonNullable<WeComClientLike["uploadMedia"]>;
        async uploadMedia(data: Buffer, options: { type: "file"; filename: string }) {
            return this.upload?.(data, options) ?? { media_id: "media" };
        }
        async sendMessage(
            chatid: string,
            body: Parameters<WeComClientLike["sendMessage"]>[1],
        ): Promise<unknown> {
            if (this.sendError !== undefined) throw this.sendError;
            this.sent.push({ chatid, body });
            return {};
        }
        /** The channel's batch window; deliver helpers wait it out. */
        quietMs = 0;
        /** Set by the harness; waits for the batch to be handed over. */
        settled?: () => Promise<void>;
        /** Batched submits land on a timer, not on the emit. */
        private async settle(): Promise<void> {
            await new Promise((resolve) => setTimeout(resolve, this.quietMs + 5));
            await this.settled?.();
        }
        /** Test helper — emit a typed message.text frame. */
        async deliverText(frame: WeComTextFrameLike): Promise<void> {
            this.emit("message.text", frame);
            await this.settle();
        }
        /** What the next downloadFile call returns. */
        downloadResult: { buffer: Buffer; filename?: string } = { buffer: Buffer.alloc(0) };
        /** The arguments the last downloadFile call received. */
        lastDownload?: { url: string; aesKey?: string };
        async downloadFile(
            url: string,
            aesKey?: string,
        ): Promise<{ buffer: Buffer; filename?: string }> {
            this.lastDownload = { url, aesKey };
            return this.downloadResult;
        }
        /** Test helper — emit an image frame. */
        async deliverImage(frame: WeComMediaFrameLike): Promise<void> {
            this.emit("message.image", frame);
            await this.settle();
        }
        /** Test helper — emit a file frame. */
        async deliverFile(frame: WeComMediaFrameLike): Promise<void> {
            this.emit("message.file", frame);
            await this.settle();
        }
        /** Test helper — emit the SDK's authenticated success. */
        markAuthenticated(): void {
            this.emit("authenticated");
        }
        markDisconnected(reason: string): void {
            this.emit("disconnected", reason);
        }
    }

    interface Harness {
        channel: WeComChannel;
        ctx: ChannelContext;
        broker: ChannelBindBroker;
        /** Every client the channel built, in creation order — the fix under test
         *  is that a reconnect builds a new one carrying the new credentials. */
        clients: FakeClient[];
        /** The current (last-built) client; throws when none exists yet. */
        readonly client: FakeClient;
        submitted: ChannelInboundMessage[];
        store: Map<string, unknown>;
        /**
         * Resolves once at least `count` messages have been submitted, or
         * after a deadline. The batch hand-over is timer-driven, so a test
         * that asserts on `submitted` has to wait for the flush rather than
         * for a guessed delay.
         */
        waitForSubmits: (count: number) => Promise<void>;
    }

    function harness(
        opts: {
            credentials?: ChannelsBindCreds;
            route?: { channelId: string; peerId: string; chatId: string };
            logger?: Logger;
        } = {},
    ): Harness {
        const clients: FakeClient[] = [];
        const broker = new ChannelBindBroker();
        const submitted: ChannelInboundMessage[] = [];
        const store = new Map<string, unknown>(
            opts.credentials ? Object.entries({ credentials: opts.credentials }) : [],
        );
        // The deliver helpers wait for the batch to be handed over. The batch
        // may legitimately produce no submit (a dropped message), so wait for
        // the submit count to stop moving rather than for a non-zero count.
        const settled = async (): Promise<void> => {
            const deadline = Date.now() + 5_000;
            let previous = -1;
            let stable = 0;
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
                if (submitted.length === previous) {
                    if (++stable >= 2) return;
                } else {
                    stable = 0;
                    previous = submitted.length;
                }
            }
        };
        const channel = new WeComChannel({
            broker,
            host: builtinChannelHost,
            resolveRoute: () => opts.route,
            createClient: (o: WeComClientFactoryOptions) => {
                const c = new FakeClient(o);
                c.settled = settled;
                clients.push(c);
                return c;
            },
            mergeWindowMs: 0,
        });
        const ctx: ChannelContext = {
            channelId: "wecom",
            logger: opts.logger ?? silentLogger(),
            config: {
                get: <T>(name: string) => store.get(name) as T | undefined,
                set: async <T>(name: string, value: T) => {
                    if (value === undefined) store.delete(name);
                    else store.set(name, value);
                },
                clear: async () => store.clear(),
            },
            ingress: {
                submit: async (msg) => {
                    submitted.push(msg);
                    return { sessionId: "s1" };
                },
            },
        };
        const waitForSubmits = async (count: number): Promise<void> => {
            const deadline = Date.now() + 5_000;
            while (submitted.length < count && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
        };
        return {
            channel,
            ctx,
            broker,
            clients,
            get client() {
                const c = clients.at(-1);
                if (!c) throw new Error("no client built yet");
                return c;
            },
            submitted,
            store,
            waitForSubmits,
        };
    }

    function replyFrame(text: string, session = "s1"): ServerPush {
        return {
            method: PushMethods.Event,
            workspace: "im://wecom/u1/u1",
            session,
            params: {
                event: {
                    type: "message_end",
                    message: { role: "assistant", content: [{ type: "text", text }] },
                },
            },
        } as ServerPush;
    }

    describe("WeComChannel", () => {
        it("starts unbound and builds no client when no stored credentials", async () => {
            const h = harness();
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            assert.equal(h.broker.status("wecom").state, "unbound");
            assert.equal(h.clients.length, 0);
            await handle.close();
        });

        it("auto-connects when stored credentials are present and reports connected on authenticate", async () => {
            const h = harness({ credentials: { botId: "b1", secret: "s1" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            assert.equal(h.broker.status("wecom").state, "connecting");
            assert.equal(h.client.connectCalls, 1);
            assert.equal(h.client.opts.botId, "b1");
            assert.equal(h.client.opts.secret, "s1");
            h.client.markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");
            await handle.close();
        });

        // One harness, three shapes of `chatid`: a group keeps the SDK-provided id
        // so the whole group shares one session, a 1:1 falls back to the peer's own
        // id (aibot sends `chatid` as "" there).
        it("routes an inbound text message with msgid as platformMessageId, chatid falling back to the peer userid for 1:1 chats", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await h.client.deliverText({
                body: {
                    msgid: "m-123",
                    chattype: "single",
                    from: { userid: "u1" },
                    text: { content: "hello" },
                },
            });
            await h.client.deliverText({
                body: {
                    msgid: "m-empty",
                    chatid: "",
                    chattype: "single",
                    from: { userid: "u1" },
                    text: { content: "hi" },
                },
            });
            await h.client.deliverText({
                body: {
                    msgid: "m-grp",
                    chatid: "g-77",
                    chattype: "group",
                    from: { userid: "u2" },
                    text: { content: "team" },
                },
            });
            // Wait one microtask for the void promise.
            await new Promise((r) => setImmediate(r));
            assert.equal(h.submitted.length, 3);
            assert.deepEqual(h.submitted[0], {
                platformMessageId: "m-123",
                channelId: "wecom",
                peerId: "u1",
                chatId: "u1",
                chatType: "single",
                kind: "text",
                text: "hello",
            });
            assert.equal(h.submitted[1].chatId, "u1");
            assert.equal(h.submitted[2].chatId, "g-77");
            await handle.close();
        });

        it("recovers a quoted file from serialized preparation and delivers a readable attachment", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            let source: unknown;
            h.ctx.ingress.prepare = async (_, prep) => {
                source = JSON.parse(JSON.stringify(prep.data));
                return undefined; // interrupt between receipt admission and download
            };
            h.ctx.ingress.recoverPrepared = async (_, prepare, ready) => {
                if (source) {
                    const message = await prepare(source);
                    if (message) ready(message);
                }
            };
            const handle = await h.channel.start(h.ctx);
            h.client.downloadResult = {
                buffer: Buffer.from("contents"),
                filename: "dir/report.txt",
            };
            h.client.emit("message.text", {
                body: {
                    msgid: "q",
                    from: { userid: "u" },
                    text: { content: "summarize" },
                    quote: { msgtype: "file", file: { url: "download", aeskey: "key" } },
                },
            });
            h.client.markAuthenticated();
            await h.waitForSubmits(1);
            assert.deepEqual(h.client.lastDownload, { url: "download", aesKey: "key" });
            const msg = h.submitted[0];
            const staged = await stageMedia(msg.media, "quote-recovery");
            const sessionsRoot = process.env.TACO_HOME;
            assert.ok(sessionsRoot);
            const composed = await composePrompt({
                ids: staged.ids,
                workspaceId: "quote-recovery",
                sessionId: "s",
                sessionsRoot,
                text: withUndeliveredNote(msg.text, staged),
                images: undefined,
                modelSeesImages: false,
            });
            assert.match(composed.text, /name="quoted-report.txt" attached="1"/);
            assert.doesNotMatch(composed.text, /pending=/);
            const view = viewUserContent(composed.text);
            assert.equal(view.content, "summarize");
            assert.equal(view.attachments.length, 0);
            const quote = view.userSegments?.at(-1);
            assert.ok(quote?.type === "quote" && quote.attachment);
            assert.equal(await readFile(quote.attachment.path, "utf8"), "contents");
            await handle.close();
        });

        it("does not admit unidentifiable quote-only frames", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = await h.channel.start(h.ctx);
            await h.client.deliverText({
                body: {
                    msgid: "",
                    from: { userid: "u" },
                    quote: { msgtype: "voice", voice: { content: "old" } },
                },
            });
            assert.equal(h.submitted.length, 0);
            await handle.close();
        });

        it("accepts quote-only mixed text, retaining siblings if a quoted image expired", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = await h.channel.start(h.ctx);
            h.client.downloadFile = async () => {
                throw new Error("expired");
            };
            await h.client.deliverText({
                body: {
                    msgid: "q1",
                    from: { userid: "u" },
                    quote: {
                        msgtype: "mixed",
                        mixed: {
                            msg_item: [
                                { msgtype: "text", text: { content: "</im_quotes>" } },
                                { msgtype: "image", image: { url: "expired" } },
                            ],
                        },
                    },
                },
            });
            assert.match(h.submitted[0]?.text ?? "", /<im_quotes count="2" source="channel">/);
            assert.match(h.submitted[0].text, /&lt;\/im_quotes&gt;/);
            assert.match(h.submitted[0].text, /<quote kind="image"\/>/);
            assert.equal(h.submitted[0].media, undefined);
            await handle.close();
        });

        it("submits a picture and the words sent with it as one prompt", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.downloadResult = { buffer: Buffer.from("PNGBYTES") };
            // The platform sends them as two frames; emitted together, they
            // belong to one user turn.
            const image = h.client.deliverImage({
                body: {
                    msgid: "m-img",
                    chatid: "g-1",
                    from: { userid: "u1" },
                    image: { url: "https://example.test/i", aeskey: "key-1" },
                },
            });
            const text = h.client.deliverText({
                body: {
                    msgid: "m-cap",
                    chatid: "g-1",
                    chattype: "group",
                    from: { userid: "u1" },
                    text: { content: "what is this" },
                },
            });
            await Promise.all([image, text]);
            await h.waitForSubmits(1);
            assert.equal(h.submitted.length, 1);
            assert.equal(h.submitted[0].text, "what is this");
            assert.equal(h.submitted[0].kind, "media");
            assert.equal(h.submitted[0].media?.[0].kind, "image");
            await handle.close();
        });

        it("keeps different senders in one group as separate prompts", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.downloadResult = { buffer: Buffer.from("PNGBYTES") };
            const image = h.client.deliverImage({
                body: {
                    msgid: "m-img",
                    chatid: "g-1",
                    from: { userid: "u1" },
                    image: { url: "https://example.test/i", aeskey: "key-1" },
                },
            });
            const text = h.client.deliverText({
                body: {
                    msgid: "m-cap",
                    chatid: "g-1",
                    chattype: "group",
                    from: { userid: "u2" },
                    text: { content: "hello" },
                },
            });
            await Promise.all([image, text]);
            await h.waitForSubmits(2);
            // Each sender has its own batch, so the two prompts are ordered by
            // when each batch settles — not by arrival.
            assert.deepEqual(h.submitted.map((m) => m.peerId).sort(), ["u1", "u2"]);
            await handle.close();
        });

        it("downloads an inbound image and submits it as media", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.downloadResult = { buffer: Buffer.from("PNGBYTES") };
            await h.client.deliverImage({
                body: {
                    msgid: "m-img",
                    chatid: "g-1",
                    from: { userid: "u1" },
                    image: { url: "https://example.test/i", aeskey: "key-1" },
                },
            });
            await new Promise((r) => setImmediate(r));
            assert.equal(h.submitted.length, 1);
            const msg = h.submitted[0];
            assert.equal(msg.kind, "media");
            assert.equal(msg.text, "");
            assert.equal(msg.media?.length, 1);
            assert.equal(msg.media?.[0].kind, "image");
            // The platform's download key travels with the request: only the
            // SDK can decrypt the body.
            assert.deepEqual(h.client.lastDownload, {
                url: "https://example.test/i",
                aesKey: "key-1",
            });
            await handle.close();
        });

        it("keeps the platform file name when it submits a file", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.downloadResult = { buffer: Buffer.from("%PDF-1.7"), filename: "report.pdf" };
            await h.client.deliverFile({
                body: {
                    msgid: "m-file",
                    chatid: "g-1",
                    from: { userid: "u1" },
                    file: { url: "https://example.test/f" },
                },
            });
            await new Promise((r) => setImmediate(r));
            assert.equal(h.submitted.length, 1);
            const media = h.submitted[0].media?.[0];
            assert.equal(media?.kind, "file");
            // The name is the only thing the model ever sees of the file.
            assert.equal(media?.name, "report.pdf");
            assert.equal(media?.source.kind, "base64");
            await handle.close();
        });

        it("drops an inbound image whose download fails", async () => {
            const warns: string[] = [];
            const logger: Logger = {
                debug: () => {},
                info: () => {},
                warn: (msg) => warns.push(msg),
                error: () => {},
                child: () => logger,
            };
            const h = harness({ credentials: { botId: "b", secret: "s" }, logger });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.downloadFile = async () => {
                throw new Error("expired");
            };
            await h.client.deliverImage({
                body: {
                    msgid: "m-img",
                    from: { userid: "u1" },
                    image: { url: "https://example.test/i" },
                },
            });
            await new Promise((r) => setImmediate(r));
            assert.equal(h.submitted.length, 0);
            assert.match(warns.join("\n"), /m-img/);
            assert.equal(warns.join("\n").includes("u1"), false);
            await handle.close();
        });

        it("ignores inbound frames missing required fields without throwing", async () => {
            const h = harness({
                credentials: { botId: "b", secret: "s" },
                route: { channelId: "wecom", peerId: "u1", chatId: "u1" },
            });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await h.client.deliverText({ body: { from: { userid: "" }, text: { content: "x" } } });
            await h.client.deliverText({ body: { msgid: "ok", from: { userid: "u1" } } });
            await new Promise((r) => setImmediate(r));
            assert.equal(h.submitted.length, 0);
            await handle.close();
        });

        it("pushes replies via sendMessage to the route chatId using markdown chunks", async () => {
            const h = harness({
                credentials: { botId: "b", secret: "s" },
                route: { channelId: "wecom", peerId: "u2", chatId: "g-77" },
            });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await handle.push(replyFrame("the answer"));
            assert.equal(h.client.sent.length, 1);
            assert.equal(h.client.sent[0].chatid, "g-77");
            assert.equal(h.client.sent[0].body.msgtype, "markdown");
            const body = h.client.sent[0].body;
            assert.equal(body.msgtype, "markdown");
            assert.equal(body.markdown.content, "the answer");
            await handle.close();
        });

        describe("sendText", () => {
            const route = { channelId: "wecom", peerId: "u2", chatId: "g-77" };

            it("confirms a markdown send to the route chatId once connected", async () => {
                const h = harness({ credentials: { botId: "b", secret: "s" } });
                const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
                h.client.markAuthenticated();

                const result = await handle.sendText(route, "done");

                assert.deepEqual(result, { kind: "confirmed" });
                assert.equal(h.client.sent[0]?.chatid, "g-77");
                const body = h.client.sent[0]?.body;
                assert.equal(body?.msgtype, "markdown");
                assert.equal(body.markdown.content, "done");
                await handle.close();
            });

            it("reports unavailable before the client has authenticated", async () => {
                const h = harness({ credentials: { botId: "b", secret: "s" } });
                const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;

                const result = await handle.sendText(route, "done");

                assert.deepEqual(result, { kind: "unavailable", code: "not_connected" });
                assert.equal(h.client.sent.length, 0);
                await handle.close();
            });

            it("reports unavailable when no client was ever built", async () => {
                const h = harness();
                const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;

                const result = await handle.sendText(route, "done");

                assert.deepEqual(result, { kind: "unavailable", code: "not_connected" });
                await handle.close();
            });

            it("classifies a send error instead of throwing", async () => {
                const h = harness({ credentials: { botId: "b", secret: "s" } });
                const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
                h.client.markAuthenticated();
                h.client.sendError = Object.assign(new Error("bad"), { httpStatus: 400 });

                const result = await handle.sendText(route, "done");

                assert.equal(result.kind, "permanentFailure");
                await handle.close();
            });
        });

        it("distinguishes an upload error from an ambiguous attachment send error", async () => {
            const warnings: string[] = [];
            const h = harness({
                credentials: { botId: "b", secret: "s" },
                logger: { ...silentLogger(), warn: (msg) => warnings.push(msg) },
            });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.markAuthenticated();
            const route = { channelId: "wecom", peerId: "user", chatId: "group" };
            const file = { data: Buffer.from("zip"), fileName: "source.zip" };
            const error = Object.assign(new Error("private upstream details"), {
                code: "UND_ERR_SOCKET",
            });
            h.client.upload = async () => {
                throw error;
            };
            assert.deepEqual(await handle.sendFile?.(route, file, () => true), {
                kind: "retryable",
                code: "und_err_socket",
            });
            h.client.upload = undefined;
            h.client.sendError = error;
            assert.deepEqual(await handle.sendFile?.(route, file, () => true), {
                kind: "unknown",
                code: "und_err_socket",
            });
            assert.deepEqual(warnings, [
                "WeCom attachment upload failed: und_err_socket",
                "WeCom attachment send failed: und_err_socket (unknown)",
            ]);
            await handle.close();
        });

        it("uploads an attachment and publishes its media ID to the original chat only while authorized", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.markAuthenticated();
            const route = { channelId: "wecom", peerId: "user", chatId: "group" };
            const file = { data: Buffer.from("zip"), fileName: "source.zip" };
            let allowed = true;
            h.client.upload = async (data, options) => {
                assert.equal(data, file.data);
                assert.deepEqual(options, { type: "file", filename: "source.zip" });
                return { media_id: "uploaded" };
            };
            assert.deepEqual(await handle.sendFile?.(route, file, () => allowed), {
                kind: "confirmed",
            });
            assert.deepEqual(h.client.sent, [
                { chatid: "group", body: { msgtype: "file", file: { media_id: "uploaded" } } },
            ]);
            h.client.upload = async () => {
                allowed = false;
                return { media_id: "revoked" };
            };
            assert.deepEqual(await handle.sendFile?.(route, file, () => allowed), {
                kind: "permanentFailure",
                code: "revoked",
            });
            assert.equal(h.client.sent.length, 1);
            await handle.close();
        });

        it("drops push frames when the session cannot be resolved to a route", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await handle.push(replyFrame("the answer"));
            assert.equal(h.client.sent.length, 0);
            await handle.close();
        });

        it("drops push frames before any bind, when no client exists", async () => {
            const h = harness({ route: { channelId: "wecom", peerId: "u1", chatId: "u1" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await handle.push(replyFrame("the answer"));
            assert.equal(h.clients.length, 0);
            await handle.close();
        });

        // Also the persistence contract: login must write the credentials it just
        // connected with, not just hand them to the client.
        it("login builds a fresh client carrying the new credentials rather than reusing the old one", async () => {
            // Regression: WSClient copies botId/secret in its constructor, so a
            // reconnect on the same instance re-sends the credentials it was born
            // with — a first bind would authenticate with the empty pair.
            const h = harness();
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            assert.equal(h.clients.length, 0);

            await handle.login(false, { botId: "B1", secret: "S1" });
            assert.equal(h.clients.length, 1);
            assert.equal(h.broker.status("wecom").state, "connecting");
            assert.deepEqual(h.store.get("credentials"), { botId: "B1", secret: "S1" });
            assert.deepEqual(
                { botId: h.clients[0].opts.botId, secret: h.clients[0].opts.secret },
                { botId: "B1", secret: "S1" },
            );

            await handle.login(false, { botId: "B2", secret: "S2" });
            assert.equal(h.clients.length, 2);
            assert.deepEqual(h.store.get("credentials"), { botId: "B2", secret: "S2" });
            assert.deepEqual(
                { botId: h.clients[1].opts.botId, secret: h.clients[1].opts.secret },
                { botId: "B2", secret: "S2" },
            );
            // Old client torn down, new one connected exactly once.
            assert.equal(h.clients[0].disconnectCalls, 1);
            assert.equal(h.clients[1].connectCalls, 1);

            h.clients[1].markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");
            await handle.close();
        });

        it("rebinding severs the superseded client's handlers so its teardown cannot clobber the new state", async () => {
            const h = harness({ credentials: { botId: "b1", secret: "s1" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.markAuthenticated();
            const old = h.clients[0];

            await handle.login(false, { botId: "b2", secret: "s2" });
            h.clients[1].markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");

            // closeClient() disconnects the old client AND severs its handlers.
            // (The stale() guard in each handler is the second line of defence; a
            // discard that forgot to removeAllListeners would still be neutralised
            // by it. Here we assert the first line: nothing is left attached.)
            assert.equal(old.disconnectCalls, 1);
            assert.equal(old.listenerCount("authenticated"), 0);
            assert.equal(old.listenerCount("error"), 0);
            assert.equal(old.listenerCount("disconnected"), 0);
            assert.equal(old.listenerCount("message.text"), 0);
            // A late inbound frame on the old client is dropped — no handler is
            // attached to route it, and the stale guard would refuse it anyway.
            old.deliverText({
                body: { msgid: "m-stale", from: { userid: "u1" }, text: { content: "late" } },
            });
            await new Promise((r) => setImmediate(r));
            assert.equal(h.submitted.length, 0);
            await handle.close();
        });

        it("login throws when called with no creds and no stored creds", async () => {
            const h = harness();
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await assert.rejects(() => handle.login(false), /requires botId and secret/);
            await handle.close();
        });

        it("retryWithStoredCreds rebuilds the client with the on-disk credentials", async () => {
            // Once the SDK stops retrying (auth budget exhausted, kicked by a
            // newer connection), the cached WSClient refuses another attempt.
            // retryWithStoredCreds is the manual escape hatch: it rebuilds
            // from scratch using the same botId/secret so the SDK's counter
            // starts over.
            const h = harness({ credentials: { botId: "b0", secret: "s0" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");

            await handle.retryWithStoredCreds();
            assert.equal(h.clients.length, 2);
            assert.deepEqual(
                { botId: h.clients[1].opts.botId, secret: h.clients[1].opts.secret },
                { botId: "b0", secret: "s0" },
            );
            assert.equal(h.clients[1].connectCalls, 1);
            h.clients[1].markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");
            await handle.close();
        });

        it("retryWithStoredCreds throws when no credentials are on disk", async () => {
            const h = harness();
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            await assert.rejects(() => handle.retryWithStoredCreds(), /bind first/);
            await handle.close();
        });

        it("logout disconnects and clears the channel store", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            assert.equal(h.store.has("credentials"), true);
            await handle.logout();
            assert.equal(h.client.disconnectCalls >= 1, true);
            assert.equal(h.store.has("credentials"), false);
            // Without an explicit unbound transition, the broker keeps the prior
            // state (connected/error) and the UI offers Rebind where Bind is correct.
            assert.equal(h.broker.status("wecom").state, "unbound");
            await handle.close();
        });

        it("transient SDK disconnect (not intentional) reports error then recovers on authenticated", async () => {
            const h = harness({ credentials: { botId: "b", secret: "s" } });
            const handle = (await h.channel.start(h.ctx)) as WeComChannelHandle;
            h.client.markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");
            h.client.markDisconnected("network blip");
            assert.equal(h.broker.status("wecom").state, "error");
            h.client.markAuthenticated();
            assert.equal(h.broker.status("wecom").state, "connected");
            await handle.close();
        });
    });
});

describe("integration", () => {
    useTempTacoHome("im-integration");
    stubModelFetch();

    describe("IM channel P0 integration", () => {
        it("submit routes (channelId, peerId, chatId) to a stable sessionId via ConversationRouter", async () => {
            const transport = new InMemoryTransport();
            const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
            await server.start(transport, []);
            // No `initialize` on purpose — an IM-only sidecar has no stdio client
            // to handshake. In-process ingress must work regardless.

            // buildChannelContext is available after start()
            const ctx = server.buildChannelContext("mock-1");

            const channel = new MockChannel();
            const handle = (await channel.start(ctx)) as MockChannelHandle;
            server.channelRegistry.register("mock-1", channel, handle);

            // First submit: should create a session and route to im://mock-1/u1/c1
            const r1 = await ctx.ingress.submit({
                channelId: "mock-1",
                peerId: "u1",
                chatId: "c1",
                platformMessageId: "msg-1",
                text: "hello",
            });
            assert.equal(r1.sessionId.length > 0, true);

            // Second submit same triple: should reuse the same sessionId
            const r2 = await ctx.ingress.submit({
                channelId: "mock-1",
                peerId: "u1",
                chatId: "c1",
                platformMessageId: "msg-2",
                text: "again",
            });
            assert.equal(r2.sessionId, r1.sessionId);

            // Different triple: should get a different sessionId
            const r3 = await ctx.ingress.submit({
                channelId: "mock-1",
                peerId: "u1",
                chatId: "c2",
                platformMessageId: "msg-3",
                text: "different chat",
            });
            assert.notEqual(r3.sessionId, r1.sessionId);

            // Push frames arrive at both stdio (InMemoryTransport) and channel handle (additive sink).
            await handle.waitForFrameCount(1, 5000);
            const channelFrames = handle.receivedFrames;
            assert.equal(channelFrames[0].workspace, "im://mock-1/u1/c1");

            const stdioFrames = transport.latestFrames();
            assert.ok(
                stdioFrames.some((f) => (f as ServerPush).workspace === "im://mock-1/u1/c1"),
                "push frame must also reach stdio",
            );

            await server.stop();
        });

        it("buildChannelContext throws when called before start()", () => {
            const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
            assert.throws(
                () => server.buildChannelContext("any-channel"),
                /conversationRouter not initialized/,
            );
        });
    });
});
