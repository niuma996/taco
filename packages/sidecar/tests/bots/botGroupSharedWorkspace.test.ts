/**
 * Group shared workspace: live membership-driven root resolution, per-policy
 * write gating, and the `<bot_group>` prompt guidance appended per turn.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { botGroupWorkspaceSubdir } from "../../src/bots/botGroupPaths.ts";
import { BotGroupStore } from "../../src/bots/botGroupStore.ts";
import { tacoHome } from "../../src/config/tacoHome.ts";
import { isSafeGroupWorkspaceRoot } from "../../src/permissions/grantRootSafety.ts";
import type { AgentMessage } from "../../src/runtime/pi/types.ts";
import {
    buildBotGroupContextHook,
    canWriteGroupSharedWorkspace,
    withBotGroupTurnContext,
} from "../../src/tags/botGroupContext.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

const tempDirs: string[] = [];
function makeHome(): string {
    const home = mkdtempSync(join(tmpdir(), "taco-group-shared-"));
    tempDirs.push(home);
    return home;
}
useTempTacoHome("group-shared");
afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
});

describe("BotGroupStore.sharedWorkspaceRootsForBot", () => {
    it("grants on join, revokes on leave and on group deletion", async () => {
        const home = makeHome();
        const store = new BotGroupStore({ home });
        const g1 = await store.create({ name: "Squad", memberBotIds: ["bot-a", "bot-b"] });
        await store.create({ name: "Other", memberBotIds: ["bot-b"] });

        const roots = store.sharedWorkspaceRootsForBot("bot-a");
        assert.deepEqual(roots, [botGroupWorkspaceSubdir(g1.id, home)]);
        assert.ok(existsSync(roots[0] as string), "shared workspace dir is created on demand");
        // A non-member group contributes nothing.
        assert.equal(roots.length, 1);

        await store.update({ groupId: g1.id, memberBotIds: ["bot-b"] });
        assert.deepEqual(store.sharedWorkspaceRootsForBot("bot-a"), []);

        await store.update({ groupId: g1.id, memberBotIds: ["bot-a", "bot-b"] });
        assert.equal(store.sharedWorkspaceRootsForBot("bot-a").length, 1);
        await store.delete(g1.id);
        assert.deepEqual(store.sharedWorkspaceRootsForBot("bot-a"), []);
    });

    it("persists allowExternalWrites on create/update", async () => {
        const store = new BotGroupStore({ home: makeHome() });
        const created = await store.create({
            name: "Trusted",
            memberBotIds: ["bot-a"],
            allowExternalWrites: true,
        });
        assert.equal(created.allowExternalWrites, true);
        const off = await store.update({ groupId: created.id, allowExternalWrites: false });
        assert.equal(off.allowExternalWrites, undefined);
        const on = await store.update({ groupId: created.id, allowExternalWrites: true });
        assert.equal(on.allowExternalWrites, true);
    });

    it("allows only the canonical group workspace leaf under TACO_HOME", async () => {
        const store = new BotGroupStore();
        const group = await store.create({ name: "Safe", memberBotIds: ["bot-a"] });
        const root = store.sharedWorkspaceRootsForBot("bot-a")[0] as string;
        assert.equal(isSafeGroupWorkspaceRoot(root), true);
        assert.equal(
            isSafeGroupWorkspaceRoot(join(tacoHome(), "bots", "bot-a", "workspace")),
            false,
        );
        assert.equal(isSafeGroupWorkspaceRoot(join(tacoHome(), "bot-groups", group.id)), false);
        assert.equal(
            isSafeGroupWorkspaceRoot(join(tacoHome(), "bot-groups", group.id, "attachments")),
            false,
        );
        assert.equal(isSafeGroupWorkspaceRoot(join(makeHome(), "workspace")), false);
    });
});

describe("canWriteGroupSharedWorkspace", () => {
    it("requires fsTools allow and an allow-scoped unattended policy", () => {
        assert.equal(
            canWriteGroupSharedWorkspace({ fsTools: "allow", unattendedPolicy: "allow-scoped" }),
            true,
        );
        for (const policy of [
            { fsTools: "allow", unattendedPolicy: "read-only" },
            { fsTools: "allow", unattendedPolicy: "queue-approval" },
            { fsTools: "read-only", unattendedPolicy: "allow-scoped" },
            { fsTools: "deny", unattendedPolicy: "allow-scoped" },
            { fsTools: "allow" },
        ] as const) {
            assert.equal(canWriteGroupSharedWorkspace(policy), false);
        }
    });
});

describe("buildBotGroupContextHook shared workspace guidance", () => {
    const baseCtx = {
        groupId: "g1",
        groupName: "Squad",
        botId: "bot-a",
        attention: "mentioned" as const,
        relayDepth: 0,
        relayLimit: 6,
        members: [{ id: "bot-a", name: "A", handle: "a" }],
    };

    async function renderTag(
        sharedWorkspace: { path: string; canWrite: boolean } | undefined,
    ): Promise<string> {
        const hook = buildBotGroupContextHook();
        return await withBotGroupTurnContext(
            { ...baseCtx, ...(sharedWorkspace ? { sharedWorkspace } : {}) },
            async () => {
                const messages: AgentMessage[] = [
                    {
                        role: "user",
                        content: [{ type: "text", text: "hello" }],
                        timestamp: Date.now(),
                    } as AgentMessage,
                ];
                const result = hook({ messages });
                return JSON.stringify(result?.messages ?? messages);
            },
        );
    }

    it("tells writable bots to save long outputs to the shared workspace", async () => {
        const text = await renderTag({ path: "/tmp/group-ws", canWrite: true });
        assert.ok(text.includes("shared_workspace: /tmp/group-ws"));
        assert.ok(text.includes("write the full content to a file there"));
        assert.ok(
            text.includes("call `groupHandoff` for the members who should review or act on it"),
        );
        assert.ok(text.includes("Handed-off members resolve the file name"));
    });

    it("tells read-only bots they can read files others saved", async () => {
        const text = await renderTag({ path: "/tmp/group-ws", canWrite: false });
        assert.ok(text.includes("shared_workspace: /tmp/group-ws"));
        assert.ok(text.includes("readable by all members"));
        assert.ok(text.includes("resolve the file name against the shared workspace path above"));
        assert.ok(text.includes("`read` tool"));
        assert.ok(!text.includes("write the full content to a file there"));
    });

    it("omits the guidance entirely without a shared workspace", async () => {
        const text = await renderTag(undefined);
        assert.ok(!text.includes("shared_workspace"));
    });
});
