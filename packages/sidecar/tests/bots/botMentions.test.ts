import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    isCurrentTurnExternallyInfluenced,
    resolveEffectiveBotGovernance,
    withBotTurnGovernance,
} from "../../src/bots/botTurnContext.ts";
import { parseGroupMentions } from "../../src/bots/groupMentions.ts";
import { withBotGroupTurnContext } from "../../src/tags/botGroupContext.ts";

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
    async function govFor(
        origin:
            | "desktop-dm"
            | "bot-group"
            | "bot-dm"
            | "scheduled-job"
            | "delegation"
            | "im-bridge",
        policy: "read-only" | "queue-approval" | "allow-scoped" = "allow-scoped",
    ) {
        return await withBotTurnGovernance({ origin, botId: "x" }, async () =>
            resolveEffectiveBotGovernance({
                toolsPolicy: {
                    fsTools: "allow",
                    shell: "allow",
                    subagents: "allow",
                    unattendedPolicy: policy,
                },
            }),
        );
    }

    describe("resolveEffectiveBotGovernance policy resolution", () => {
        const allowScopedProfile = {
            toolsPolicy: {
                fsTools: "allow" as const,
                shell: "allow" as const,
                subagents: "allow" as const,
                unattendedPolicy: "allow-scoped" as const,
            },
        };

        it("keeps the owner's desktop DM interactive regardless of profile", async () => {
            const gov = await govFor("desktop-dm");
            assert.equal(gov.mode, "interactive");
            assert.equal(gov.policy, "allow-scoped");
        });

        it("applies the configured policy across every non-desktop origin without ceilings", async () => {
            for (const origin of [
                "bot-group",
                "bot-dm",
                "im-bridge",
                "scheduled-job",
                "delegation",
            ] as const) {
                const gov = await govFor(origin);
                assert.equal(gov.policy, "allow-scoped");
                assert.equal(gov.mode, "allow-scoped");
            }
        });

        it("keeps queue-approval and read-only configured values on non-desktop origins", async () => {
            for (const origin of [
                "bot-group",
                "bot-dm",
                "im-bridge",
                "scheduled-job",
                "delegation",
            ] as const) {
                assert.equal((await govFor(origin, "queue-approval")).mode, "queue-approval");
                assert.equal((await govFor(origin, "read-only")).mode, "read-only");
            }
        });

        it("clamps externally influenced non-desktop turns to read-only", async () => {
            for (const origin of [
                "bot-group",
                "bot-dm",
                "im-bridge",
                "scheduled-job",
                "delegation",
            ] as const) {
                const gov = await withBotTurnGovernance(
                    { origin, botId: "x", externallyInfluenced: true },
                    async () => resolveEffectiveBotGovernance(allowScopedProfile),
                );
                assert.equal(gov.policy, "read-only", origin);
                assert.equal(gov.mode, "read-only", origin);
            }
            const desktop = await withBotTurnGovernance(
                { origin: "desktop-dm", botId: "x", externallyInfluenced: true },
                async () => resolveEffectiveBotGovernance(allowScopedProfile),
            );
            assert.equal(desktop.mode, "interactive");
            assert.equal(desktop.policy, "allow-scoped");
        });

        it("detects external influence from direct IM, governance flag, and group context", async () => {
            assert.equal(
                await withBotTurnGovernance({ origin: "im-bridge", botId: "x" }, async () =>
                    isCurrentTurnExternallyInfluenced(),
                ),
                true,
            );
            assert.equal(
                await withBotTurnGovernance(
                    { origin: "bot-group", botId: "x", externallyInfluenced: true },
                    async () => isCurrentTurnExternallyInfluenced(),
                ),
                true,
            );
            assert.equal(
                await withBotGroupTurnContext(
                    {
                        groupId: "g1",
                        groupName: "G",
                        botId: "x",
                        attention: "mentioned",
                        relayDepth: 0,
                        relayLimit: 6,
                        members: [],
                        externallyInfluenced: true,
                    },
                    async () => isCurrentTurnExternallyInfluenced(),
                ),
                true,
            );
            assert.equal(
                await withBotTurnGovernance({ origin: "desktop-dm", botId: "x" }, async () =>
                    isCurrentTurnExternallyInfluenced(),
                ),
                false,
            );
        });
    });
});
