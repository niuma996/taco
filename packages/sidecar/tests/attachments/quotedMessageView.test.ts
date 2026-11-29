import assert from "node:assert/strict";
import { it } from "node:test";
import { buildAttachmentsTag } from "../../src/attachments/attachmentsTag.ts";
import { composePrompt } from "../../src/attachments/composePrompt.ts";
import { viewUserContent } from "../../src/attachments/userMessageView.ts";
import {
    quotesFromAgentMessages,
    textsFromAgentMessages,
} from "../../src/runtime/harness/messageText.ts";
import { serializeMessagesForFacts } from "../../src/tags/factExtractor.ts";
import { buildImQuotesTag } from "../../src/tags/imQuotes.ts";
import { buildMessageQuotesTag } from "../../src/tags/messageQuotes.ts";
import { promptTitle } from "../../src/tags/policy/visibility.ts";
import {
    registerExtensionTag,
    tagRegistry,
    unregisterExtensionTag,
} from "../../src/tags/registry.ts";

it("projects text and quoted files in source order, without duplicating images or file chips", () => {
    const file = {
        name: "quoted-a&b.png",
        size: 1,
        kind: "image" as const,
        mimeType: "image/png",
        path: "/session/1.png",
        inlined: true,
    };
    const own = {
        name: "own.png",
        path: "/session/2.png",
        size: file.size,
        kind: file.kind,
        mimeType: file.mimeType,
    };
    const q1 = buildImQuotesTag([{ kind: "text", text: "<literal> &lt;" }]);
    const q2 =
        '<im_quotes count="2" source="channel"><quote kind="image" name="quoted-a&amp;b.png" attached="1" attachment_index="2"/><quote kind="file" name="lost.pdf"/></im_quotes>';
    const raw = ["first", q1, "second", q2, buildAttachmentsTag([own, file])].join("\n\n");
    const view = viewUserContent([
        { type: "text", text: raw },
        { type: "image", mimeType: "image/png", data: "AA==" },
    ]);
    assert.equal(tagRegistry.im_quotes.tuiVisibility, "quote");
    assert.deepEqual(view.userSegments, [
        { type: "text", text: "first" },
        { type: "quote", kind: "text", text: "<literal> &lt;" },
        { type: "text", text: "second" },
        { type: "quote", kind: "image", name: file.name, attachment: file },
        { type: "quote", kind: "file", name: "lost.pdf" },
    ]);
    assert.deepEqual(view.attachments, [own]);
    assert.deepEqual(view.content, [{ type: "text", text: "first\n\n\n\nsecond" }]);
    assert.equal(promptTitle(q1), "");
    assert.doesNotMatch(
        serializeMessagesForFacts([{ role: "user", content: raw, timestamp: 0 }]),
        /literal|lost.pdf/,
    );
});
it("keeps quote-only bubbles but never surfaces nested hidden content or fenced XML samples as quotes", () => {
    const q = buildImQuotesTag([{ kind: "voice", text: "transcription" }]);
    assert.equal(viewUserContent(q).empty, false);
    assert.equal(viewUserContent(`<instructions>${q}</instructions>`).empty, true);
    const sample = '```xml\n<im_quotes><quote kind="text">sample</quote></im_quotes>\n```';
    assert.equal(viewUserContent(sample).userSegments, undefined);
    assert.equal(viewUserContent(sample).content, sample);
});
it("supports quoted plain text registered by an extension without interpreting it as IM markup", () => {
    const name = "extension_quote";
    assert.ok(registerExtensionTag({ ...tagRegistry.im_quotes, name, tuiVisibility: "quote" }));
    try {
        assert.deepEqual(viewUserContent(`<${name}>a &lt; b</${name}>`).userSegments, [
            { type: "quote", kind: "text", text: "a < b" },
        ]);
    } finally {
        unregisterExtensionTag(name);
    }
});
it("projects Taco session message_quotes with role and messageId before author text", async () => {
    const composed = await composePrompt({
        ids: undefined,
        text: "Please explain this part",
        images: undefined,
        quotes: [
            { role: "assistant", messageId: "msg-42", text: "use <foo> & bar" },
            { role: "user", messageId: "msg-10", text: "earlier question" },
        ],
        workspaceId: "ws",
        sessionsRoot: "/tmp",
        sessionId: "s1",
        modelSeesImages: false,
    });
    const view = viewUserContent(composed.text);
    assert.equal(tagRegistry.message_quotes.tuiVisibility, "quote");
    assert.deepEqual(view.userSegments, [
        {
            type: "quote",
            kind: "text",
            role: "assistant",
            messageId: "msg-42",
            text: "use <foo> & bar",
        },
        {
            type: "quote",
            kind: "text",
            role: "user",
            messageId: "msg-10",
            text: "earlier question",
        },
        { type: "text", text: "Please explain this part" },
    ]);
    assert.equal(view.content, "Please explain this part");
    assert.equal(promptTitle(composed.text), "Please explain this part");
    assert.equal(buildMessageQuotesTag([{ text: "   " }]), "");

    const drained = [{ role: "user" as const, content: composed.text, timestamp: 1 }];
    assert.deepEqual(textsFromAgentMessages(drained), ["Please explain this part"]);
    assert.deepEqual(quotesFromAgentMessages(drained), [
        { role: "assistant", messageId: "msg-42", text: "use <foo> & bar" },
        { role: "user", messageId: "msg-10", text: "earlier question" },
    ]);
});
