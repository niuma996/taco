import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { PreparedInbound } from "@taco-ai/builtin-channels/batcher";
import type { ChannelContext, ChannelQuoteHost, Logger } from "@taco-ai/builtin-channels/contract";
import {
    buildBase64MediaRef,
    createPreparedInboundBatcher,
    inboundBatchKey,
    normalizeChatTarget,
    prepareWithIngress,
    recoverPreparedInbound,
} from "@taco-ai/builtin-channels/inbound-helpers";
import { pushReplyFrame, sendTwoPhaseFile } from "@taco-ai/builtin-channels/outbound";
import type { ImRoute, ServerPush } from "@taco-ai/protocol";
import { PushMethods } from "@taco-ai/protocol";

function makeLogger(): {
    logger: Logger;
    warns: string[];
    errors: string[];
} {
    const warns: string[] = [];
    const errors: string[] = [];
    const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: (msg) => warns.push(msg),
        error: (msg) => errors.push(msg),
        child: () => logger,
    };
    return { logger, warns, errors };
}

function makeAssistantFrame(session: string | undefined, text: string): ServerPush {
    return {
        method: PushMethods.Event,
        ...(session !== undefined ? { session } : {}),
        params: {
            event: {
                type: "message_end",
                message: {
                    role: "assistant",
                    content: [{ type: "text", text }],
                },
            },
        },
    } as ServerPush;
}

function makeChannelContext(overrides: Partial<ChannelContext["ingress"]> = {}): {
    ctx: ChannelContext;
    warns: string[];
    errors: string[];
    submitted: unknown[];
} {
    const { logger, warns, errors } = makeLogger();
    const submitted: unknown[] = [];
    const ctx = {
        channelId: "wechat",
        logger,
        config: {
            get: () => undefined,
            set: async () => {},
            clear: async () => {},
        },
        ingress: {
            submit: async (msg) => {
                submitted.push(msg);
                return { sessionId: "s-1" };
            },
            submitBatch: async (msgs) => {
                submitted.push(msgs);
                return { sessionId: "s-1", batchId: "b-1" };
            },
            ...overrides,
        },
    } as ChannelContext;
    return { ctx, warns, errors, submitted };
}

describe("builtin-channels inbound helpers", () => {
    it("normalizeChatTarget falls back to peerId for empty or whitespace chatId", () => {
        assert.deepEqual(normalizeChatTarget("u1", ""), { chatId: "u1", chatType: "single" });
        assert.deepEqual(normalizeChatTarget("u1", "   "), { chatId: "u1", chatType: "single" });
        assert.deepEqual(normalizeChatTarget("u1", undefined), {
            chatId: "u1",
            chatType: "single",
        });
        assert.deepEqual(normalizeChatTarget("u1", "u1"), { chatId: "u1", chatType: "single" });
    });

    it("normalizeChatTarget derives group for distinct chatId and respects explicit chatType", () => {
        assert.deepEqual(normalizeChatTarget("u1", " g-9 "), { chatId: "g-9", chatType: "group" });
        assert.deepEqual(normalizeChatTarget("u1", "g-9", "single"), {
            chatId: "g-9",
            chatType: "single",
        });
        assert.deepEqual(normalizeChatTarget("u1", "", "group"), {
            chatId: "u1",
            chatType: "group",
        });
    });

    it("inboundBatchKey normalizes blank chatId and separates distinct peers in a group", () => {
        assert.equal(inboundBatchKey("u1", ""), "u1\u0000u1");
        assert.equal(inboundBatchKey("u1", "  "), "u1\u0000u1");
        assert.notEqual(inboundBatchKey("u1", "grp-1"), inboundBatchKey("u2", "grp-1"));
    });

    it("buildBase64MediaRef encodes data, infers MIME, and conditionally includes quoteKey", () => {
        const host: ChannelQuoteHost = {
            safeFileName: (n) => n,
            mimeTypeFromName: (n) =>
                n.endsWith(".png") ? "image/png" : "application/octet-stream",
            buildImQuotesTag: () => "",
        };
        const plain = buildBase64MediaRef(host, {
            kind: "image",
            name: "photo.png",
            buffer: Buffer.from("abc"),
        });
        assert.deepEqual(plain, {
            kind: "image",
            name: "photo.png",
            source: { kind: "base64", mimeType: "image/png", data: "YWJj" },
        });
        assert.equal("quoteKey" in plain, false);

        const quoted = buildBase64MediaRef(host, {
            kind: "file",
            name: "report.bin",
            buffer: Buffer.from("hi"),
            quoteKey: "q-1",
        });
        assert.deepEqual(quoted, {
            kind: "file",
            name: "report.bin",
            quoteKey: "q-1",
            source: { kind: "base64", mimeType: "application/octet-stream", data: "aGk=" },
        });
    });

    it("prepareWithIngress delegates to ctx.ingress.prepare when present and falls back otherwise", async () => {
        const sample: PreparedInbound = {
            platformMessageId: "m-1",
            channelId: "wechat",
            peerId: "u1",
            chatId: "u1",
            text: "hello",
            media: undefined,
        };
        let prepareCalledWith: unknown;
        const { ctx: withPrepare } = makeChannelContext({
            prepare: async (source, persisted, fn) => {
                prepareCalledWith = { source, persisted };
                return fn();
            },
        });
        const res1 = await prepareWithIngress(
            withPrepare,
            {
                platformMessageId: "m-1",
                channelId: "wechat",
                peerId: "u1",
                chatId: "u1",
                text: "hello",
            },
            "wechat",
            { raw: 1 },
            async () => sample,
        );
        assert.deepEqual(res1, sample);
        assert.notEqual(res1, sample);
        assert.deepEqual((prepareCalledWith as { persisted: unknown }).persisted, {
            format: "wechat",
            data: { raw: 1 },
        });

        const { ctx: withoutPrepare } = makeChannelContext();
        const res2 = await prepareWithIngress(
            withoutPrepare,
            {
                platformMessageId: "m-2",
                channelId: "wechat",
                peerId: "u1",
                chatId: "u1",
                text: "",
            },
            "wechat",
            {},
            async () => undefined,
        );
        assert.equal(res2, undefined);
    });

    it("recoverPreparedInbound honors isActive guards and logs on rejection", async () => {
        const enqueued: PreparedInbound[] = [];
        let active = true;
        const sample: PreparedInbound = {
            platformMessageId: "m-1",
            channelId: "wecom",
            peerId: "u1",
            chatId: "u1",
            text: "recovered",
            media: undefined,
        };
        const { ctx } = makeChannelContext({
            recoverPrepared: async (_format, _prep, onReady) => {
                active = false;
                onReady(sample);
            },
        });
        recoverPreparedInbound({
            ctx,
            format: "wecom",
            isActive: () => active,
            prepare: async () => sample,
            enqueue: (m) => enqueued.push(m),
        });
        await new Promise((r) => setImmediate(r));
        assert.equal(enqueued.length, 0);

        const { ctx: failingCtx, errors } = makeChannelContext({
            recoverPrepared: async () => {
                throw new Error("disk error");
            },
        });
        recoverPreparedInbound({
            ctx: failingCtx,
            format: "wecom",
            isActive: () => true,
            prepare: async () => undefined,
            enqueue: () => {},
        });
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(errors, ["inbox recovery failed"]);
    });

    it("createPreparedInboundBatcher drops undefined items and respects isActive on flush", async () => {
        const sample: PreparedInbound = {
            platformMessageId: "m-1",
            channelId: "wechat",
            peerId: "u1",
            chatId: "u1",
            text: "hi",
            media: undefined,
        };
        let active = true;
        const { ctx, submitted } = makeChannelContext();
        const batcher = createPreparedInboundBatcher({
            ctx,
            quietMs: 0,
            maxWaitMs: 0,
            isActive: () => active,
        });
        batcher.push("u1\u0000u1", Promise.resolve(undefined));
        batcher.push("u1\u0000u1", Promise.resolve(sample));
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(submitted.length, 1);
        assert.deepEqual(submitted[0], [
            {
                platformMessageId: "m-1",
                channelId: "wechat",
                peerId: "u1",
                chatId: "u1",
                kind: "text",
                text: "hi",
            },
        ]);

        active = false;
        batcher.push("u1\u0000u1", Promise.resolve(sample));
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(submitted.length, 1);
        batcher.dispose();
    });
});

describe("builtin-channels outbound helpers", () => {
    it("pushReplyFrame enforces isReady before route lookup and chunks delivered replies", async () => {
        const { logger, warns } = makeLogger();
        let routeLookups = 0;
        const sent: { route: ImRoute; chunk: string }[] = [];

        await pushReplyFrame({
            frame: makeAssistantFrame("s-1", "hello"),
            maxMessageLength: 5,
            logger,
            isReady: () => false,
            resolveRoute: () => {
                routeLookups++;
                return { channelId: "wecom", peerId: "u1", chatId: "c1" };
            },
            sendChunk: async (route, chunk) => {
                sent.push({ route, chunk });
            },
        });
        assert.equal(routeLookups, 0);
        assert.deepEqual(warns, ["channel not connected, reply dropped"]);

        warns.length = 0;
        await pushReplyFrame({
            frame: makeAssistantFrame("s-1", "hello"),
            maxMessageLength: 5,
            logger,
            isReady: () => true,
            resolveRoute: () => undefined,
            sendChunk: async (route, chunk) => {
                sent.push({ route, chunk });
            },
        });
        assert.deepEqual(warns, ["no peer for session, reply dropped"]);
        assert.equal(sent.length, 0);

        const route: ImRoute = { channelId: "wecom", peerId: "u1", chatId: "c1" };
        await pushReplyFrame({
            frame: makeAssistantFrame("s-1", "hello world"),
            maxMessageLength: 6,
            logger,
            resolveRoute: () => route,
            sendChunk: async (r, chunk) => {
                sent.push({ route: r, chunk });
            },
        });
        assert.deepEqual(
            sent.map((s) => s.chunk),
            ["hello", "world"],
        );
    });

    it("sendTwoPhaseFile keeps upload retryable errors retryable and skips deliver", async () => {
        const { logger, warns } = makeLogger();
        let delivered = false;
        const result = await sendTwoPhaseFile({
            label: "WeCom",
            logger,
            authorized: () => true,
            isBindingChanged: () => false,
            upload: async () => {
                throw Object.assign(new Error("busy"), { httpStatus: 503 });
            },
            deliver: async () => {
                delivered = true;
            },
        });
        assert.deepEqual(result, { kind: "retryable", code: "http_503" });
        assert.equal(delivered, false);
        assert.deepEqual(warns, ["WeCom attachment upload failed: http_503"]);
    });

    it("sendTwoPhaseFile checks bindingChanged before authorized after upload", async () => {
        const { logger } = makeLogger();
        let authChecks = 0;
        let delivered = false;
        const result = await sendTwoPhaseFile({
            label: "WeChat",
            logger,
            authorized: () => {
                authChecks++;
                return false;
            },
            isBindingChanged: () => true,
            upload: async () => ({ id: "up-1" }),
            deliver: async () => {
                delivered = true;
            },
        });
        assert.deepEqual(result, { kind: "permanentFailure", code: "binding_changed" });
        assert.equal(authChecks, 0);
        assert.equal(delivered, false);

        const revoked = await sendTwoPhaseFile({
            label: "WeChat",
            logger,
            authorized: () => false,
            isBindingChanged: () => false,
            upload: async () => ({ id: "up-2" }),
            deliver: async () => {
                delivered = true;
            },
        });
        assert.deepEqual(revoked, { kind: "permanentFailure", code: "revoked" });
        assert.equal(delivered, false);
    });

    it("sendTwoPhaseFile promotes retryable deliver errors to unknown and preserves non-retryable kinds", async () => {
        const { logger, warns } = makeLogger();
        const promoted = await sendTwoPhaseFile({
            label: "WeChat",
            logger,
            authorized: () => true,
            isBindingChanged: () => false,
            upload: async () => "token",
            deliver: async () => {
                throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
            },
        });
        assert.deepEqual(promoted, { kind: "unknown", code: "etimedout" });
        assert.deepEqual(warns, ["WeChat attachment send failed: etimedout (unknown)"]);

        warns.length = 0;
        const permanent = await sendTwoPhaseFile({
            label: "WeCom",
            logger,
            authorized: () => true,
            isBindingChanged: () => false,
            upload: async () => "token",
            deliver: async () => {
                throw Object.assign(new Error("bad request"), { httpStatus: 400 });
            },
        });
        assert.deepEqual(permanent, { kind: "permanentFailure", code: "http_400" });
        assert.deepEqual(warns, ["WeCom attachment send failed: http_400 (permanentFailure)"]);

        const ok = await sendTwoPhaseFile({
            label: "WeCom",
            logger,
            authorized: () => true,
            isBindingChanged: () => false,
            upload: async () => "token",
            deliver: async () => {},
        });
        assert.deepEqual(ok, { kind: "confirmed" });
    });
});
