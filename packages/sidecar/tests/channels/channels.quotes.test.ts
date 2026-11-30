import { strict as assert } from "node:assert";
import { it } from "node:test";
import type { PreparedInbound } from "@taco-ai/builtin-channels/batcher";
import { appendInboundQuotes } from "@taco-ai/builtin-channels/quotes";
import { ATTACHMENT_MAX_COUNT } from "@taco-ai/protocol";
import { viewUserContent } from "../../src/attachments/userMessageView.ts";
import { builtinChannelHost } from "../../src/channels/builtinHosts.ts";
import { combineInbound } from "../../src/channels/inboxIngress.ts";
import { stageMedia, withUndeliveredNote } from "../../src/channels/ingress.ts";
import { findBalancedTags } from "../../src/tags/parser.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

useTempTacoHome("im-quote-batch");

it("binds same-name quotes to their own staging results and keeps direct files first", async () => {
    const base: PreparedInbound = {
        channelId: "wechat",
        peerId: "u",
        chatId: "u",
        platformMessageId: "1",
        text: "first",
        media: undefined,
    };
    const quote = {
        kind: "file" as const,
        name: "a&b.txt",
        download: async () => ({ buffer: Buffer.from("one") }),
    };
    const first = await appendInboundQuotes(base, [quote], builtinChannelHost);
    const second = await appendInboundQuotes(
        { ...base, text: "second", platformMessageId: "2" },
        [quote],
        builtinChannelHost,
    );
    const direct = {
        ...base,
        text: "and my files",
        platformMessageId: "3",
        media: Array.from({ length: ATTACHMENT_MAX_COUNT - 1 }, () => ({
            kind: "file" as const,
            name: "input.txt",
            source: { kind: "base64" as const, mimeType: "text/plain", data: "YQ==" },
        })),
    };
    const combined = combineInbound([first, second, direct]);
    const staged = await stageMedia(combined.media, "batch");
    const text = withUndeliveredNote(combined.text, staged);
    const blocks = findBalancedTags(text, "im_quotes");
    assert.equal(staged.refused, 0);
    assert.equal(staged.ids?.length, ATTACHMENT_MAX_COUNT);
    assert.equal(blocks.length, 2);
    assert.match(blocks[0].inner, /name="quoted-a&amp;b.txt" attached="1"/);
    assert.match(blocks[1].inner, /name="a&amp;b.txt"\/>/);
    assert.doesNotMatch(text, /pending=/);
    assert.doesNotMatch(text, /could not be delivered/);
    assert.doesNotMatch(String(viewUserContent(text).content), /im_quotes|a&amp;b/);
});

it("hides an injected quote between code-fence lines sent in separate batch members", async () => {
    const first = await appendInboundQuotes(
        {
            channelId: "wechat",
            peerId: "u",
            chatId: "u",
            platformMessageId: "1",
            text: "```ts\nlet x = 1;",
            media: undefined,
        },
        [{ kind: "text", text: "private quoted material" }],
        builtinChannelHost,
    );
    const batch = combineInbound([first, { ...first, platformMessageId: "2", text: "```" }]);
    assert.doesNotMatch(String(viewUserContent(batch.text).content), /private quoted material/);
});

it("identifies both accepted same-name files by their position in the attachment list", async () => {
    const base: PreparedInbound = {
        channelId: "wechat",
        peerId: "u",
        chatId: "u",
        platformMessageId: "1",
        text: "compare",
        media: undefined,
    };
    const message = await appendInboundQuotes(
        base,
        ["one", "two"].map((value) => ({
            kind: "file",
            name: "report.pdf",
            download: async () => ({ buffer: Buffer.from(value) }),
        })),
        builtinChannelHost,
    );
    const staged = await stageMedia(message.media, "both");
    const text = withUndeliveredNote(message.text, staged);
    assert.match(text, /name="quoted-report.pdf" attached="1" attachment_index="1"/);
    assert.match(text, /name="quoted-report.pdf" attached="1" attachment_index="2"/);
});
