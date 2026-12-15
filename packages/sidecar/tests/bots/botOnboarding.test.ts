import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { MASTER_BOT_ID, makeBotCwd } from "@taco-ai/protocol";
import { viewUserContent } from "../../src/attachments/userMessageView.ts";
import { BotCoordinator } from "../../src/bots/botCoordinator.ts";
import {
    assessBotReadiness,
    BOT_ONBOARDING_TAG,
    buildBotOnboardingPrompt,
    isDefaultAgentsMdBoilerplate,
} from "../../src/bots/botOnboarding.ts";
import { botDir } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { WorkspaceRegistry } from "../../src/server/workspaceRegistry.ts";
import { createBotClusterTools } from "../../src/tools/botClusterTools.ts";
import { WorkspaceAssociationStore } from "../../src/workspace/associationStore.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "taco-bot-onboard-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

describe("botOnboarding readiness & hidden prompt", () => {
    it("classifies master, complete, partial, and minimal bots accurately", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });

        const master = store.ensureMasterSync();
        const masterDetail = store.get(MASTER_BOT_ID);
        assert.equal(
            assessBotReadiness({
                bot: master,
                agentsMd: masterDetail.agentsMd,
                skillNames: [],
                associatedWorkspaces: [],
                masterWorkspaceCount: 3,
                peerBotCount: 1,
            }).level,
            "master",
        );

        const minimal = await store.create({ name: "Fresh Bot" });
        assert.equal(isDefaultAgentsMdBoilerplate(minimal.agentsMd, minimal.bot.name), true);
        assert.equal(
            assessBotReadiness({
                bot: minimal.bot,
                agentsMd: minimal.agentsMd,
                skillNames: [],
                associatedWorkspaces: [],
            }).level,
            "minimal",
        );

        const partial = await store.create({
            name: "Product Helper",
            description: "Helps prioritize product specs and user stories.",
        });
        assert.equal(
            assessBotReadiness({
                bot: partial.bot,
                agentsMd: partial.agentsMd,
                skillNames: [],
                associatedWorkspaces: [],
            }).level,
            "partial",
        );

        const complete = await store.create({
            name: "Staff Engineer",
            description: "Reviews pull requests and debugs production TypeScript services.",
            agentsMd: [
                "# Staff Engineer",
                "",
                "## Workflow",
                "- Always run targeted tests before claiming a fix is complete.",
                "- Review changes for correctness, edge cases, and clear modularity.",
            ].join("\n"),
        });
        assert.equal(
            assessBotReadiness({
                bot: complete.bot,
                agentsMd: complete.agentsMd,
                skillNames: ["code-review"],
                associatedWorkspaces: ["/repo/app"],
            }).level,
            "complete",
        );
    });

    it("wraps onboarding prompt in hidden <bot_onboarding> tag stripped from TUI view", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const minimal = await store.create({ name: "Blank Bot" });
        const prompt = buildBotOnboardingPrompt({
            bot: minimal.bot,
            agentsMd: minimal.agentsMd,
            skillNames: [],
            associatedWorkspaces: [],
        });

        assert.ok(prompt.startsWith(`<${BOT_ONBOARDING_TAG}>`));
        assert.ok(prompt.endsWith(`</${BOT_ONBOARDING_TAG}>`));
        assert.ok(prompt.includes("readiness: minimal"));
        assert.ok(prompt.includes("botUpdateSelf"));

        const view = viewUserContent(prompt);
        assert.equal(view.empty, true);
        assert.equal(view.content, "");
    });
});

describe("BotCoordinator.onboard", () => {
    it("runs once, deduplicates concurrent calls, persists onboardedAt, and skips subsequent opens", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const created = await store.create({ name: "Scout" });
        const calls: Array<{
            botId: string;
            sessionId: string;
            promptText: string;
            uiLocale?: string;
        }> = [];
        let releaseTurn!: () => void;
        const turnGate = new Promise<void>((resolve) => {
            releaseTurn = resolve;
        });

        const coordinator = new BotCoordinator({
            store,
            workspaces: new WorkspaceRegistry(() => Promise.reject(new Error("unused"))),
            associations: new WorkspaceAssociationStore({ home }),
            disposeWorkspace: async () => undefined,
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: () => undefined,
            runOnboardingTurn: async (params) => {
                calls.push(params);
                await turnGate;
            },
        });

        // Two concurrent calls should deduplicate onto the same session and single turn.
        const first = await coordinator.control.onboard({ botId: created.bot.id, uiLocale: "zh" });
        const second = await coordinator.control.onboard({ botId: created.bot.id, uiLocale: "zh" });
        assert.equal(first.started, true);
        assert.equal(first.alreadyOnboarded, false);
        assert.equal(first.readiness, "minimal");
        assert.equal(second.sessionId, first.sessionId);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.uiLocale, "zh");

        releaseTurn();
        await coordinator.drainOnboarding();

        const persisted = store.get(created.bot.id).bot;
        assert.equal(persisted.defaultDmSessionId, first.sessionId);
        assert.equal(typeof persisted.onboardedAt, "number");

        // Subsequent call must short-circuit without running another turn.
        const third = await coordinator.control.onboard({ botId: created.bot.id });
        assert.equal(third.started, false);
        assert.equal(third.alreadyOnboarded, true);
        assert.equal(third.sessionId, first.sessionId);
        assert.equal(calls.length, 1);
    });

    it("clears defaultDmSessionId and allows retry when the initial onboarding prompt fails", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const created = await store.create({ name: "Retry Bot" });
        let attempts = 0;

        const coordinator = new BotCoordinator({
            store,
            workspaces: new WorkspaceRegistry(() => Promise.reject(new Error("unused"))),
            associations: new WorkspaceAssociationStore({ home }),
            disposeWorkspace: async () => undefined,
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: () => undefined,
            runOnboardingTurn: async () => {
                attempts++;
                if (attempts === 1) {
                    throw new Error("no API key configured");
                }
            },
        });

        const failed = await coordinator.control.onboard({ botId: created.bot.id });
        assert.equal(failed.started, true);
        await coordinator.drainOnboarding();

        const afterFail = store.get(created.bot.id).bot;
        assert.equal(afterFail.onboardedAt, undefined);
        assert.equal(afterFail.defaultDmSessionId, undefined);

        const retried = await coordinator.control.onboard({ botId: created.bot.id });
        assert.equal(retried.started, true);
        assert.notEqual(retried.sessionId, failed.sessionId);
        await coordinator.drainOnboarding();

        const afterSuccess = store.get(created.bot.id).bot;
        assert.equal(afterSuccess.defaultDmSessionId, retried.sessionId);
        assert.equal(typeof afterSuccess.onboardedAt, "number");
        assert.equal(attempts, 2);
    });

    it("includes local skills and associations when assessing readiness", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const associations = new WorkspaceAssociationStore({ home });
        const created = await store.create({
            name: "Template Bot",
            agentsMd:
                "# Template Bot\n\nOwn release engineering, changelog curation, and canary rollouts for the app.",
        });
        mkdirSync(join(botDir(created.bot.id, home), ".taco", "skills", "release-flow"), {
            recursive: true,
        });
        const repoDir = mkdtempSync(join(tmpdir(), "taco-bot-assoc-repo-"));
        tempDirs.push(repoDir);
        await associations.set(
            { scope: "workspace", id: makeBotCwd(created.bot.id) },
            { entries: [{ path: repoDir }] },
        );

        let capturedPrompt = "";
        const coordinator = new BotCoordinator({
            store,
            workspaces: new WorkspaceRegistry(() => Promise.reject(new Error("unused"))),
            associations,
            disposeWorkspace: async () => undefined,
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: () => undefined,
            runOnboardingTurn: async (p) => {
                capturedPrompt = p.promptText;
            },
        });

        const res = await coordinator.control.onboard({ botId: created.bot.id });
        await coordinator.drainOnboarding();
        assert.equal(res.readiness, "complete");
        assert.ok(capturedPrompt.includes("skills: release-flow"));
        assert.ok(capturedPrompt.includes(`associated_workspaces: ${repoDir}`));
    });

    it("triggers based on actual DM chat existence (empty/deleted sessions re-trigger; real DM skips)", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        store.ensureMasterSync();

        const sessions = new Map<string, number>();
        const groupSessionId = "bg-01900000-0000-7000-8000-000000000001";
        const peerDmSessionId = "peer-01900000-0000-7000-8000-000000000002";
        sessions.set(groupSessionId, 10);
        sessions.set(peerDmSessionId, 6);
        sessions.set("empty-dm-1", 0);
        // Simulate stale onboardedAt pointing at an empty session — must still send greeting!
        await store.setOnboardingState(MASTER_BOT_ID, {
            defaultDmSessionId: "empty-dm-1" as never,
            onboardedAt: Date.now() - 60_000,
        });
        await store.update({
            botId: MASTER_BOT_ID,
            peerDmSessionId: peerDmSessionId as never,
        });

        let promptedCount = 0;
        const fakeRuntime = {
            defaultModel: { id: "claude-sonnet" },
            listSessions: async () =>
                [...sessions.keys()].map((id) => ({ id, path: `/tmp/${id}.jsonl` })),
            getSessionMessageCount: async (id: string) => sessions.get(id) ?? 0,
            createSession: async (id: string) => {
                sessions.set(id, 0);
                return { id, path: `/tmp/${id}.jsonl` };
            },
            setPlaceholderTitle: async () => undefined,
            attach: async (id: string) => ({
                prompt: async () => {
                    promptedCount++;
                    sessions.set(id, 2);
                },
            }),
            invalidateListCache: () => undefined,
        };

        const coordinator = new BotCoordinator({
            store,
            workspaces: new WorkspaceRegistry(() => Promise.reject(new Error("unused"))),
            associations: new WorkspaceAssociationStore({ home }),
            ensureWorkspace: async () => fakeRuntime as never,
            disposeWorkspace: async () => undefined,
            // Even if the group was deleted (empty listGroupSessionIds), `bg-` & `peer-` sessions
            // must NEVER be mistaken for user DM history.
            listGroupSessionIds: () => new Set(),
            resolveMasterWorkspaceRoots: () => ["/repo/a"],
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: () => undefined,
        });

        // 1. Only a group session + empty DM exist → Master has never chatted in DM → sends greeting!
        const first = await coordinator.control.onboard({ botId: MASTER_BOT_ID, uiLocale: "zh" });
        await coordinator.drainOnboarding();
        assert.equal(first.started, true);
        assert.equal(first.alreadyOnboarded, false);
        assert.equal(first.readiness, "master");
        assert.equal(promptedCount, 1);

        // 2. Now Master has a DM session with 2 messages → subsequent open attaches without re-sending!
        const second = await coordinator.control.onboard({ botId: MASTER_BOT_ID, uiLocale: "zh" });
        assert.equal(second.started, false);
        assert.equal(second.alreadyOnboarded, true);
        assert.equal(second.sessionId, first.sessionId);
        assert.equal(promptedCount, 1);

        // 3. If the user deletes the DM chat history, opening Master again sends a fresh greeting!
        sessions.delete(first.sessionId);
        const third = await coordinator.control.onboard({ botId: MASTER_BOT_ID, uiLocale: "zh" });
        await coordinator.drainOnboarding();
        assert.equal(third.started, true);
        assert.equal(third.alreadyOnboarded, false);
        assert.equal(promptedCount, 2);
    });
});

describe("botUpdateSelf tool", () => {
    it("updates own description and AGENTS.md via bridge and rejects empty updates", async () => {
        const home = makeTempHome();
        const store = new BotStore({ home });
        const created = await store.create({ name: "Evolving Bot" });
        const updates: string[] = [];

        const coordinator = new BotCoordinator({
            store,
            workspaces: new WorkspaceRegistry(() => Promise.reject(new Error("unused"))),
            associations: new WorkspaceAssociationStore({ home }),
            disposeWorkspace: async () => undefined,
            getFallbackDefaults: () => ({}),
            emitBotsUpdated: (p) => updates.push(`${p.reason}:${p.botId}`),
        });

        const tools = createBotClusterTools({
            selfBotId: created.bot.id,
            listPeers: () => ({ bots: [], groups: [] }),
            sendDirectMessage: async () => ({ delivered: true, sessionId: "s1" }),
            sendToGroup: async () => ({ msgId: "m1", groupId: "g1" }),
            readGroupHistory: () => ({ groupId: "g1", messages: [], hasMore: false }),
            updateSelf: async (patch) => {
                const res = await coordinator.control.update({
                    botId: created.bot.id,
                    ...patch,
                });
                return {
                    id: res.bot.id,
                    name: res.bot.name,
                    handle: res.bot.handle,
                    description: res.bot.description,
                    updatedAt: res.bot.updatedAt,
                };
            },
        });

        const updateSelfTool = tools.find((t) => t.name === "botUpdateSelf");
        assert.ok(updateSelfTool);

        await assert.rejects(() =>
            updateSelfTool.execute(
                "tc-0",
                {},
                undefined as never,
                undefined as never,
                undefined as never,
                undefined as never,
            ),
        );

        await updateSelfTool.execute(
            "tc-1",
            {
                description: "Writes crisp product PRDs and prioritizes roadmap trade-offs.",
                agentsMd:
                    "# Product Partner\n\nAlways structure PRDs with problem, goals, and metrics.",
            },
            undefined as never,
            undefined as never,
            undefined as never,
            undefined as never,
        );

        const reloaded = store.get(created.bot.id);
        assert.equal(
            reloaded.bot.description,
            "Writes crisp product PRDs and prioritizes roadmap trade-offs.",
        );
        assert.ok(reloaded.agentsMd.includes("Always structure PRDs"));
        assert.ok(updates.includes(`updated:${created.bot.id}`));
    });
});
