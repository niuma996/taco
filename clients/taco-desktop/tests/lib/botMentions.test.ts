import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    linkifyMentionsMarkdown,
    type MentionMember,
    parseMentionHref,
    splitMentions,
} from "../../src/lib/botMentions";

const MEMBERS: MentionMember[] = [
    { id: "bot-alice", handle: "alice", name: "Alice" },
    { id: "bot-alice2", handle: "alice-2", name: "Alice Two" },
    { id: "bot-bob", handle: "bob", name: "产品经理" },
];

describe("botMentions", () => {
    it("splits @handle, @name, @all, and @全体成员 while ignoring emails", () => {
        const segs = splitMentions(
            "Hi @alice, @alice-2, @产品经理, @all, @全体成员; email foo@alice.com",
            MEMBERS,
        );
        assert.deepEqual(segs, [
            { kind: "text", text: "Hi " },
            { kind: "bot", text: "@alice", botId: "bot-alice" },
            { kind: "text", text: ", " },
            { kind: "bot", text: "@alice-2", botId: "bot-alice2" },
            { kind: "text", text: ", " },
            { kind: "bot", text: "@产品经理", botId: "bot-bob" },
            { kind: "text", text: ", " },
            { kind: "all", text: "@all" },
            { kind: "text", text: ", " },
            { kind: "all", text: "@全体成员" },
            { kind: "text", text: "; email foo@alice.com" },
        ]);
    });

    it("skips fenced code blocks, 4-space/tab indented code blocks, and blockquotes", () => {
        const md = [
            "Ping @alice",
            "```ts",
            "const x = '@alice';",
            "```",
            "    const indented = '@alice';",
            "\tconst tabbed = '@bob';",
            "> quoted @alice",
            "After @all",
        ].join("\n");

        assert.equal(
            linkifyMentionsMarkdown(md, MEMBERS),
            [
                "Ping [@alice](taco-mention:bot/bot-alice)",
                "```ts",
                "const x = '@alice';",
                "```",
                "    const indented = '@alice';",
                "\tconst tabbed = '@bob';",
                "> quoted @alice",
                "After [@all](taco-mention:all)",
            ].join("\n"),
        );
    });

    it("preserves inline code spans (single and multi-backtick)", () => {
        const md = "Use `@alice` and ``keep `@bob` here`` then ping @alice";
        assert.equal(
            linkifyMentionsMarkdown(md, MEMBERS),
            "Use `@alice` and ``keep `@bob` here`` then ping [@alice](taco-mention:bot/bot-alice)",
        );
    });

    it("never creates nested links inside Markdown links, images, reference links, or autolinks", () => {
        const md = [
            "See [the @alice doc](https://example.com/@alice) and ![@bob avatar](img.png) cc @alice",
            "Ref [check @alice][ref-1] and [outer [inner] @alice](https://example.com) cc @bob",
            "[ref-1]: https://example.com/@alice",
            "Autolink <https://example.com/@alice> and <foo@alice.org> cc @all",
        ].join("\n");

        assert.equal(
            linkifyMentionsMarkdown(md, MEMBERS),
            [
                "See [the @alice doc](https://example.com/@alice) and ![@bob avatar](img.png) cc [@alice](taco-mention:bot/bot-alice)",
                "Ref [check @alice][ref-1] and [outer [inner] @alice](https://example.com) cc [@bob](taco-mention:bot/bot-bob)",
                "[ref-1]: https://example.com/@alice",
                "Autolink <https://example.com/@alice> and <foo@alice.org> cc [@all](taco-mention:all)",
            ].join("\n"),
        );
    });

    it("still linkifies mentions after an unmatched opening bracket", () => {
        assert.equal(
            linkifyMentionsMarkdown("note [unclosed @alice", MEMBERS),
            "note [unclosed [@alice](taco-mention:bot/bot-alice)",
        );
    });

    it("parses taco-mention hrefs", () => {
        assert.deepEqual(parseMentionHref("taco-mention:all"), { kind: "all" });
        assert.deepEqual(parseMentionHref("taco-mention:bot/bot-alice"), {
            kind: "bot",
            botId: "bot-alice",
        });
        assert.equal(parseMentionHref("https://example.com"), undefined);
    });

    it("restricts highlighting when allowedBotIds or allowAll: false is provided", () => {
        const opts = { allowedBotIds: new Set(["bot-bob"]), allowAll: false };
        assert.deepEqual(splitMentions("Hi @alice, @bob, @all", MEMBERS, opts), [
            { kind: "text", text: "Hi @alice, " },
            { kind: "bot", text: "@bob", botId: "bot-bob" },
            { kind: "text", text: ", @all" },
        ]);
        assert.equal(
            linkifyMentionsMarkdown("Hi @alice, @bob, @all", MEMBERS, opts),
            "Hi @alice, [@bob](taco-mention:bot/bot-bob), @all",
        );
        assert.equal(
            linkifyMentionsMarkdown("Hi @alice, @all", MEMBERS, {
                allowedBotIds: new Set(),
                allowAll: false,
            }),
            "Hi @alice, @all",
        );
    });
});
