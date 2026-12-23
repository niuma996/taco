import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    originPolicyCeiling,
    resolveEffectiveBotGovernance,
    withBotTurnGovernance,
} from "../../src/bots/botTurnContext.ts";
import { parseGroupMentions } from "../../src/bots/groupMentions.ts";

describe("groupMentions", () => {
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
});

describe("botTurnContext", () => {
    const allowScopedMaster = {
        toolsPolicy: {
            fsTools: "allow" as const,
            shell: "allow" as const,
            subagents: "allow" as const,
            unattendedPolicy: "allow-scoped" as const,
        },
    };

    async function govFor(
        origin: Parameters<typeof withBotTurnGovernance>[0]["origin"] extends never
            ? never
            : "desktop-dm" | "bot-group" | "bot-dm" | "scheduled-job" | "delegation" | "im-bridge",
    ) {
        return await withBotTurnGovernance({ origin, botId: "x" }, async () =>
            resolveEffectiveBotGovernance(allowScopedMaster),
        );
    }

    describe("resolveEffectiveBotGovernance trust ceilings", () => {
        it("keeps the owner's desktop DM interactive regardless of profile", async () => {
            const gov = await govFor("desktop-dm");
            assert.equal(gov.mode, "interactive");
            assert.equal(gov.policy, "allow-scoped");
        });

        it("caps im-bridge at read-only even for an allow-scoped bot", async () => {
            const gov = await govFor("im-bridge");
            assert.equal(gov.policy, "read-only");
            assert.equal(gov.mode, "read-only");
        });

        it("caps bot-group and bot-dm at queue-approval", async () => {
            assert.equal((await govFor("bot-group")).policy, "queue-approval");
            assert.equal((await govFor("bot-dm")).policy, "queue-approval");
        });

        it("leaves internal triggers (scheduled-job, delegation) at the configured policy", async () => {
            assert.equal((await govFor("scheduled-job")).policy, "allow-scoped");
            assert.equal((await govFor("delegation")).policy, "allow-scoped");
        });

        it("never promotes a stricter configured policy", async () => {
            const gov = await withBotTurnGovernance(
                { origin: "delegation", botId: "x" },
                async () =>
                    resolveEffectiveBotGovernance({
                        toolsPolicy: {
                            fsTools: "read-only" as const,
                            shell: "deny" as const,
                            subagents: "deny" as const,
                            unattendedPolicy: "read-only" as const,
                        },
                    }),
            );
            assert.equal(gov.policy, "read-only");
        });

        it("declares a ceiling for every origin", () => {
            assert.equal(originPolicyCeiling("desktop-dm"), "interactive");
            assert.equal(originPolicyCeiling("im-bridge"), "read-only");
            assert.equal(originPolicyCeiling("bot-group"), "queue-approval");
            assert.equal(originPolicyCeiling("bot-dm"), "queue-approval");
            assert.equal(originPolicyCeiling("scheduled-job"), "allow-scoped");
            assert.equal(originPolicyCeiling("delegation"), "allow-scoped");
        });
    });
});
