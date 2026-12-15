/**
 * Bot trigger-origin trust tiers: the configured `unattendedPolicy` is
 * clamped to the origin's ceiling, so a permissive profile (e.g. Master's
 * `allow-scoped`) cannot unlock write/approval powers on an untrusted or
 * unattended surface.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    originPolicyCeiling,
    resolveEffectiveBotGovernance,
    withBotTurnGovernance,
} from "../../src/bots/botTurnContext.ts";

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
        const gov = await withBotTurnGovernance({ origin: "delegation", botId: "x" }, async () =>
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
