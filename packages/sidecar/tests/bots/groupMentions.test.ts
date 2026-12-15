import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseGroupMentions } from "../../src/bots/groupMentions.ts";

const MEMBERS = [
    { id: "bot-eng", handle: "engineer", name: "研发助手" },
    { id: "bot-rev", handle: "reviewer", name: "代码审校" },
    { id: "bot-dup-1", handle: "helper-1", name: "助手" },
    { id: "bot-dup-2", handle: "helper-2", name: "助手" },
];

describe("parseGroupMentions", () => {
    it("matches @handle case-insensitively and unambiguous @name", () => {
        const res = parseGroupMentions("请 @Engineer 和 @代码审校 看一下这个问题", MEMBERS);
        assert.equal(res.all, false);
        assert.deepEqual(res.botIds, ["bot-eng", "bot-rev"]);
    });

    it("matches @all and @全体成员", () => {
        assert.equal(parseGroupMentions("大家注意 @all", MEMBERS).all, true);
        assert.equal(parseGroupMentions("@全体成员 开会了", MEMBERS).all, true);
    });

    it("ignores mentions inside fenced code blocks, inline code, blockquotes, and emails", () => {
        const text = [
            "普通邮箱 user@engineer.com 不算提及",
            "行内代码 `@reviewer` 也不算",
            "> 引用里的 @engineer 和 @all 不算",
            "```ts",
            "// @engineer @all",
            "```",
            "只有正文里的 @reviewer 生效",
        ].join("\n");
        const res = parseGroupMentions(text, MEMBERS);
        assert.equal(res.all, false);
        assert.deepEqual(res.botIds, ["bot-rev"]);
    });

    it("does not mis-route ambiguous duplicate display names", () => {
        const res = parseGroupMentions("请 @助手 回答", MEMBERS);
        assert.deepEqual(res.botIds, []);
        const byHandle = parseGroupMentions("请 @helper-2 回答", MEMBERS);
        assert.deepEqual(byHandle.botIds, ["bot-dup-2"]);
    });
});
