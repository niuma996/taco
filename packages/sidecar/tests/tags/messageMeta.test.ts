// The `message_meta` tag — the local send time of a user message.

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    buildMessageMetaTag,
    inboundMessageMeta,
    inboundSender,
    localTimestamp,
    MESSAGE_META_TAG,
    withInboundSender,
} from "../../src/tags/messageMeta.ts";
import { stripNonAuthorTags } from "../../src/tags/policy/visibility.ts";
import { tagRegistry } from "../../src/tags/registry.ts";

describe("message_meta tag", () => {
    it("is registered hidden + summarize so it reaches the model but not the chat", () => {
        const spec = tagRegistry.message_meta;
        assert.equal(spec.tuiVisibility, "hidden");
        assert.equal(spec.compression.kind, "summarize");
        assert.equal(spec.scope, "user-request");
    });

    it("carries the send time as a sent_at attribute", () => {
        const tag = buildMessageMetaTag(new Date(2026, 11, 2, 10, 13, 25));
        assert.match(tag, /<message_meta sent_at="2026-12-02T10:13:25[+-]\d{2}:\d{2}">/);
        assert.ok(tag.includes(`</${MESSAGE_META_TAG}>`));
    });

    it("formats the local time with its UTC offset", () => {
        const stamp = localTimestamp(new Date(2026, 11, 2, 10, 13, 25));
        assert.match(stamp, /^2026-12-02T10:13:25([+-]\d{2}:\d{2})$/);
    });

    it("stays out of the text the user sees", () => {
        const stored = `hello\n\n${buildMessageMetaTag(undefined, { sender: "zhangsan" })}`;
        assert.equal(stripNonAuthorTags(stored), "hello\n\n");
    });

    it("returns no metadata when no inbound context is active", () => {
        // Handler stubs can omit workspaceKey at runtime; an empty store is a no-op.
        assert.equal(inboundMessageMeta(undefined as unknown as string, "s1"), undefined);
    });

    it("includes sender attribute when supplied and propagates via withInboundSender", async () => {
        const tag = buildMessageMetaTag(new Date(2026, 11, 2, 10, 13, 25), { sender: "zhangsan" });
        assert.match(
            tag,
            /<message_meta sent_at="2026-12-02T10:13:25[+-]\d{2}:\d{2}" sender="zhangsan">/,
        );

        assert.equal(inboundSender("im://wecom/zhangsan/grp1", "s1"), undefined);
        await withInboundSender("im://wecom/zhangsan/grp1", "s1", "zhangsan", async () => {
            assert.equal(inboundSender("im://wecom/zhangsan/grp1", "s1"), "zhangsan");
            assert.equal(inboundSender("im://wecom/zhangsan/grp1", "s2"), undefined);
        });
        assert.equal(inboundSender("im://wecom/zhangsan/grp1", "s1"), undefined);
    });
});
