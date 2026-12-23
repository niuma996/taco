import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { asSessionId, makeBotCwd } from "@taco-ai/protocol";
import { BotCoordinator } from "../../src/bots/botCoordinator.ts";
import { resolveBotDmActivityById } from "../../src/bots/botDmActivity.ts";
import { botDir, botSessionsRoot } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import { JsonlSessionRepo } from "../../src/runtime/pi/values.ts";
import {
    saveSessionMetadataIndex,
    sessionMetadataIndexPath,
} from "../../src/runtime/session/sessionMetadataIndex.ts";
import type { WorkspaceRuntime } from "../../src/runtime/workspace.ts";
import { WorkspaceRegistry } from "../../src/server/workspaceRegistry.ts";
import { WorkspaceAssociationStore } from "../../src/workspace/associationStore.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "taco-bot-dm-activity-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

async function writeSessionFile(
    home: string,
    botId: string,
    sessionId: string,
    timestampMs: number,
): Promise<{ path: string; modifiedAt: number }> {
    const sessionsRoot = botSessionsRoot(botId, home);
    const sessionCwd = resolve(botDir(botId, home));
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(sessionCwd, { recursive: true });
    const repo = new JsonlSessionRepo({
        fileSystem: new NodeExecutionEnv({ cwd: sessionCwd }),
        sessionsRoot,
    });
    const session = await repo.create(
        { id: asSessionId(sessionId), cwd: sessionCwd },
        harnessContext,
    );
    await session.close(harnessContext);
    const listedBefore = await repo.list({ cwd: sessionCwd }, harnessContext);
    const createdMeta = listedBefore.find((entry) => entry.id === sessionId);
    assert.ok(createdMeta, `expected session ${sessionId} to exist`);
    appendFileSync(
        createdMeta.path,
        `${JSON.stringify({
            type: "message",
            id: `msg-${sessionId}`,
            parentId: null,
            timestamp: timestampMs,
            message: { role: "user", content: [{ type: "text", text: "hello" }] },
        })}\n`,
        "utf8",
    );
    const listed = await repo.list({ cwd: sessionCwd }, harnessContext);
    const meta = listed.find((entry) => entry.id === sessionId);
    assert.ok(meta, `expected session ${sessionId} to exist`);
    return { path: meta.path, modifiedAt: meta.modifiedAt ?? statSync(meta.path).mtimeMs };
}

describe("resolveBotDmActivityById & bots.list dmActivityByBotId", () => {
    it("reads verified main DM content activity without instantiating dormant runtimes", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const alpha = await store.create({ name: "Alpha" });
        const beta = await store.create({ name: "Beta" });
        const gamma = await store.create({ name: "Gamma" });

        const alphaDmTime = 1_700_000_100_000;
        const betaDmTime = 1_700_000_500_000;
        const noiseTime = 1_700_000_999_000;

        await writeSessionFile(home, alpha.bot.id, "dm-alpha", alphaDmTime);
        await writeSessionFile(home, alpha.bot.id, `peer-${alpha.bot.id}-beta`, noiseTime);
        await writeSessionFile(home, alpha.bot.id, "im-bridge-tg", noiseTime);
        await writeSessionFile(home, alpha.bot.id, "sched-daily", noiseTime);
        await writeSessionFile(home, beta.bot.id, "dm-beta", betaDmTime);

        await store.setOnboardingState(alpha.bot.id, {
            defaultDmSessionId: asSessionId("dm-alpha"),
        });
        await store.setOnboardingState(beta.bot.id, { defaultDmSessionId: asSessionId("dm-beta") });
        await store.setOnboardingState(gamma.bot.id, {
            defaultDmSessionId: asSessionId("deleted-dm"),
        });

        // Bump profile updatedAt for alpha to ensure profile edits do not leak in.
        await store.update({ botId: alpha.bot.id, description: "edited later" });

        let ensuredCount = 0;
        const workspaces = new WorkspaceRegistry(async () => {
            ensuredCount += 1;
            throw new Error("should never instantiate dormant bot runtime");
        });

        const coordinator = new BotCoordinator({
            store,
            workspaces,
            associations: new WorkspaceAssociationStore({ home }),
            disposeWorkspace: async () => {},
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: () => {},
        });

        const listed = await coordinator.control.list({});
        assert.equal(ensuredCount, 0);
        assert.ok(listed.dmActivityByBotId);
        assert.equal(listed.dmActivityByBotId[alpha.bot.id], alphaDmTime);
        assert.equal(listed.dmActivityByBotId[beta.bot.id], betaDmTime);
        assert.equal(listed.dmActivityByBotId[gamma.bot.id], undefined);
    });

    it("uses metadata index hits and falls back to disk scan on mtime mismatch", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const hitBot = await store.create({ name: "Hit" });
        const staleBot = await store.create({ name: "Stale" });

        const hitMeta = await writeSessionFile(home, hitBot.bot.id, "dm-hit", 1_700_000_010_000);
        const staleMeta = await writeSessionFile(
            home,
            staleBot.bot.id,
            "dm-stale",
            1_700_000_222_000,
        );

        await saveSessionMetadataIndex(
            sessionMetadataIndexPath(
                botSessionsRoot(hitBot.bot.id, home),
                resolve(botDir(hitBot.bot.id, home)),
            ),
            new Map([
                [
                    asSessionId("dm-hit"),
                    {
                        name: "Hit DM",
                        facts: {},
                        activityAt: 1_700_000_999_123,
                        titleSource: undefined,
                        messageCount: 2,
                        modifiedAt: hitMeta.modifiedAt,
                    },
                ],
            ]),
        );

        await saveSessionMetadataIndex(
            sessionMetadataIndexPath(
                botSessionsRoot(staleBot.bot.id, home),
                resolve(botDir(staleBot.bot.id, home)),
            ),
            new Map([
                [
                    asSessionId("dm-stale"),
                    {
                        name: "Stale DM",
                        facts: {},
                        activityAt: 1_600_000_000_000,
                        titleSource: undefined,
                        messageCount: 1,
                        modifiedAt: staleMeta.modifiedAt - 10,
                    },
                ],
            ]),
        );

        await store.setOnboardingState(hitBot.bot.id, {
            defaultDmSessionId: asSessionId("dm-hit"),
        });
        await store.setOnboardingState(staleBot.bot.id, {
            defaultDmSessionId: asSessionId("dm-stale"),
        });

        const workspaces = new WorkspaceRegistry(async () => {
            throw new Error("should not ensure");
        });

        const activity = await resolveBotDmActivityById(store.list(), { home, workspaces });
        assert.equal(activity[hitBot.bot.id], 1_700_000_999_123);
        assert.equal(activity[staleBot.bot.id], 1_700_000_222_000);
    });

    it("prefers warm WorkspaceRuntime cache and isolates per-bot failures", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const warmBot = await store.create({ name: "Warm" });
        const brokenBot = await store.create({ name: "Broken" });
        await store.setOnboardingState(warmBot.bot.id, {
            defaultDmSessionId: asSessionId("dm-warm"),
        });
        await store.setOnboardingState(brokenBot.bot.id, {
            defaultDmSessionId: asSessionId("dm-broken"),
        });

        const warmRuntime = {
            listSessions: async () => [{ id: asSessionId("dm-warm"), createdAt: 100 }],
            getSessionActivityAt: async (id: string) => (id === "dm-warm" ? 42_000 : undefined),
        } as unknown as WorkspaceRuntime;

        const brokenRuntime = {
            listSessions: async () => {
                throw new Error("boom");
            },
        } as unknown as WorkspaceRuntime;

        const workspaces = new WorkspaceRegistry(async (cwd) =>
            cwd === makeBotCwd(warmBot.bot.id) ? warmRuntime : brokenRuntime,
        );
        await workspaces.ensure(makeBotCwd(warmBot.bot.id));
        await workspaces.ensure(makeBotCwd(brokenBot.bot.id));

        const activity = await resolveBotDmActivityById(store.list(), { home, workspaces });
        assert.equal(activity[warmBot.bot.id], 42_000);
        assert.equal(activity[brokenBot.bot.id], undefined);
    });

    it("returns an empty dmActivityByBotId object when no bots have main DM sessions", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        await store.create({ name: "Quiet" });
        const workspaces = new WorkspaceRegistry(async () => {
            throw new Error("should not ensure");
        });
        const coordinator = new BotCoordinator({
            store,
            workspaces,
            associations: new WorkspaceAssociationStore({ home }),
            disposeWorkspace: async () => {},
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: () => {},
        });

        const listed = await coordinator.control.list({});
        assert.deepEqual(listed.dmActivityByBotId, {});
    });
});
