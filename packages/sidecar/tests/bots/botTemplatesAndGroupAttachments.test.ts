import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
    asWorkspaceId,
    type BotGroupMessage,
    type BotGroupProfile,
    type BotProfile,
    type BotTemplateSummary,
    createRpcRequest,
    ErrorCodes,
    makeBotCwd,
    RPC,
} from "@taco-ai/protocol";
import { stageFromData } from "../../src/attachments/attachmentStore.ts";
import { BotGroupCoordinator, type BotTurnExecutor } from "../../src/bots/botGroupCoordinator.ts";
import { makeBotGroupCwd } from "../../src/bots/botGroupPaths.ts";
import { BotGroupStore } from "../../src/bots/botGroupStore.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { BotTemplateStore } from "../../src/bots/botTemplateStore.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import type { ImageContent } from "../../src/runtime/pi/types.ts";
import type { JobsControl } from "../../src/runtime/serverRpcSurface.ts";
import type { Job } from "../../src/scheduler/types.ts";
import { SidecarServer } from "../../src/server/server.ts";

const PNG_1X1_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

function createInMemoryJobsControl(): { control: JobsControl; jobs: Job[] } {
    const jobs: Job[] = [];
    let seq = 0;
    const control: JobsControl = {
        list: async () => [...jobs],
        get: async (id) => jobs.find((j) => j.id === id) ?? null,
        create: async (job) => {
            const saved: Job = { ...job, id: `job-${++seq}`, history: [] };
            jobs.push(saved);
            return saved;
        },
        update: async (job) => {
            const idx = jobs.findIndex((j) => j.id === job.id);
            if (idx >= 0) jobs[idx] = job;
            return job;
        },
        delete: async (id) => {
            const idx = jobs.findIndex((j) => j.id === id);
            if (idx >= 0) jobs.splice(idx, 1);
        },
        runNow: async () => ({ status: "ok" }),
        history: async () => [],
    };
    return { control, jobs };
}

describe("Bot template defaultJobs lifecycle", () => {
    it("instantiates template defaultJobs on bots.create, honors skipDefaultJobs, and cleans up on purge", async () => {
        const home = makeTempDir("taco-tpl-jobs-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        const { control: jobsControl, jobs } = createInMemoryJobsControl();
        const server = new SidecarServer({
            providerKeyStore: new ProviderKeyStore({}),
            jobs: jobsControl,
        });
        try {
            // Built-in `researcher` ships with a paused weekly digest job.
            const createdRes = await server.dispatchRpc(
                createRpcRequest("1", RPC.botsCreate, {
                    name: "Analyst Alpha",
                    templateId: "researcher",
                }),
            );
            assert.equal(createdRes.ok, true);
            if (!createdRes.ok) return;
            const botA = (createdRes.result as { bot: BotProfile }).bot;
            assert.equal(jobs.length, 1);
            assert.equal(jobs[0]?.name, "Weekly Research Digest");
            assert.equal(jobs[0]?.enabled, false);
            assert.equal(jobs[0]?.args.workspace, makeBotCwd(botA.id));

            // skipDefaultJobs skips instantiating template jobs.
            const skippedRes = await server.dispatchRpc(
                createRpcRequest("2", RPC.botsCreate, {
                    name: "Analyst Beta",
                    templateId: "researcher",
                    skipDefaultJobs: true,
                }),
            );
            assert.equal(skippedRes.ok, true);
            assert.equal(jobs.length, 1);

            // Exporting a bot as template snapshots its scheduled jobs as paused defaultJobs.
            const savedTplRes = await server.dispatchRpc(
                createRpcRequest("3", RPC.botTemplatesSaveFromBot, {
                    botId: botA.id,
                    name: "Custom Research Bundle",
                }),
            );
            assert.equal(savedTplRes.ok, true);
            if (!savedTplRes.ok) return;
            const savedTpl = (savedTplRes.result as { template: BotTemplateSummary }).template;
            assert.equal(savedTpl.defaultJobs?.length, 1);
            assert.equal(savedTpl.defaultJobs?.[0]?.name, "Weekly Research Digest");

            // Purging the bot deletes its scheduled jobs.
            const delRes = await server.dispatchRpc(
                createRpcRequest("4", RPC.botsDelete, { botId: botA.id, purge: true }),
            );
            assert.equal(delRes.ok, true);
            assert.equal(jobs.length, 0);
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });

    it("parses and validates defaultJobs when importing a template directory", async () => {
        const home = makeTempDir("taco-tpl-import-home-");
        const bundleDir = makeTempDir("taco-tpl-import-src-");
        mkdirSync(bundleDir, { recursive: true });
        writeFileSync(join(bundleDir, "AGENTS.md"), "# Ops Watcher\nMonitor deploys.\n");
        writeFileSync(
            join(bundleDir, "template.json"),
            JSON.stringify({
                name: "Ops Watcher",
                description: "Checks production health",
                defaultJobs: [
                    {
                        name: "Hourly Health Check",
                        schedule: { kind: "interval", ms: 3_600_000 },
                        prompt: "Check error rates.",
                        enabled: false,
                    },
                    // Invalid entry without prompt should be skipped cleanly.
                    {
                        name: "Broken",
                        schedule: { kind: "cron", expr: "* * * * *" },
                    },
                ],
            }),
        );

        const store = new BotTemplateStore({ home });
        const imported = await store.importDir({ dirPath: bundleDir });
        assert.equal(imported.defaultJobs?.length, 1);
        assert.equal(imported.defaultJobs?.[0]?.name, "Hourly Health Check");
        assert.deepEqual(imported.defaultJobs?.[0]?.schedule, { kind: "interval", ms: 3_600_000 });
    });

    it("strips instance-specific channels policy on saveFromBot and rejects symlinks on applyAssetsToBotDir", async () => {
        const home = makeTempDir("taco-tpl-sec-");
        const botStore = new BotStore({ home });
        const templateStore = new BotTemplateStore({ home });

        const { bot } = await botStore.create({
            name: "Ops Bot",
            handle: "ops",
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                channels: {
                    mode: "allowlist",
                    allowedChannels: ["feishu"],
                    allowedRoutes: [
                        { channelId: "feishu", chatId: "oc_secret_chat", peerId: "ou_secret_peer" },
                    ],
                },
            },
        });

        const saved = await templateStore.saveFromBot(botStore, {
            botId: bot.id,
            name: "Portable Ops",
        });
        assert.equal(saved.defaultToolsPolicy.channels, undefined);

        // Tamper with stored template by planting a symlink inside .taco/skills
        const resolved = templateStore.resolve(saved.id);
        assert.ok(resolved.dirPath);
        const skillsDir = join(resolved.dirPath, ".taco", "skills");
        mkdirSync(skillsDir, { recursive: true });
        symlinkSync("/etc/hosts", join(skillsDir, "escape"));

        const targetDir = makeTempDir("taco-bot-target-");
        assert.throws(() => templateStore.applyAssetsToBotDir(resolved, targetDir), /symlink/i);
    });
});

describe("Bot group attachments and message quotes", () => {
    it("commits staged attachments and quotes into group messages and delivers images to member bots", async () => {
        const home = makeTempDir("taco-group-att-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        try {
            const botStore = new BotStore({ home });
            const groupStore = new BotGroupStore({ home });
            const { bot: eng } = await botStore.create({ name: "Eng", handle: "eng" });

            const capturedPrompts: Array<{ promptText: string; images?: ImageContent[] }> = [];
            const emittedMessages: BotGroupMessage[] = [];

            const executor: BotTurnExecutor = {
                runGroupTurn: async (params) => {
                    capturedPrompts.push({ promptText: params.promptText, images: params.images });
                    return { text: "Looks good!", noReply: false };
                },
                runDirectMessageTurn: async () => undefined,
            };

            const coordinator = new BotGroupCoordinator({
                botStore,
                groupStore,
                executor,
                emitGroupUpdated: () => undefined,
                emitGroupMessage: ({ message }) => emittedMessages.push(message),
                emitMemberStatus: () => undefined,
            });

            const { group } = await coordinator.control.create({
                name: "Design Review",
                memberBotIds: [eng.id],
            });

            const staged = await stageFromData(
                makeBotGroupCwd(group.id),
                "mockup.png",
                PNG_1X1_BASE64,
                "image/png",
            );

            const { message } = await coordinator.control.send({
                groupId: group.id,
                text: "@eng please review this mockup",
                attachments: [staged.id],
                quotes: [{ role: "assistant", messageId: "prev-1", text: "Eng: share the draft" }],
            });

            await coordinator.drain();

            assert.equal(message.attachments?.length, 1);
            assert.equal(message.attachments?.[0]?.name, "mockup.png");
            assert.equal(existsSync(message.attachments?.[0]?.path ?? ""), true);
            assert.equal(message.quotes?.length, 1);
            assert.equal(message.quotes?.[0]?.messageId, "prev-1");

            assert.equal(capturedPrompts.length, 1);
            assert.match(
                capturedPrompts[0]?.promptText ?? "",
                /\[Quote \(assistant\)\]: Eng: share the draft/,
            );
            assert.match(capturedPrompts[0]?.promptText ?? "", /\[Attachment: mockup\.png/);
            assert.equal(capturedPrompts[0]?.images?.length, 1);
            assert.equal(capturedPrompts[0]?.images?.[0]?.mimeType, "image/png");
            assert.equal(emittedMessages.length, 2);
        } finally {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });

    it("allows attachment.stage against botgroup:// only for existing groups via RPC", async () => {
        const home = makeTempDir("taco-group-stage-rpc-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        try {
            const botRes = await server.dispatchRpc(
                createRpcRequest("1", RPC.botsCreate, { name: "Helper" }),
            );
            assert.equal(botRes.ok, true);
            if (!botRes.ok) return;
            const bot = (botRes.result as { bot: BotProfile }).bot;

            const grpRes = await server.dispatchRpc(
                createRpcRequest("2", RPC.botGroupsCreate, {
                    name: "Attach Squad",
                    memberBotIds: [bot.id],
                }),
            );
            assert.equal(grpRes.ok, true);
            if (!grpRes.ok) return;
            const group = (grpRes.result as { group: BotGroupProfile }).group;

            // Missing group is rejected with NotFound.
            const badStage = await server.dispatchRpc(
                createRpcRequest("3", RPC.attachmentStage, {
                    workspace: asWorkspaceId("botgroup://missing-group"),
                    name: "note.txt",
                    data: Buffer.from("hi").toString("base64"),
                    mimeType: "text/plain",
                }),
            );
            assert.equal(badStage.ok, false);
            if (!badStage.ok) assert.equal(badStage.error.code, ErrorCodes.NotFound);

            // Existing group succeeds and can be sent without text (attachment-only message).
            const okStage = await server.dispatchRpc(
                createRpcRequest("4", RPC.attachmentStage, {
                    workspace: asWorkspaceId(`botgroup://${group.id}`),
                    name: "note.txt",
                    data: Buffer.from("hello group").toString("base64"),
                    mimeType: "text/plain",
                }),
            );
            assert.equal(okStage.ok, true);
            if (!okStage.ok) return;
            const stagedId = (okStage.result as { id: string }).id;

            const sendRes = await server.dispatchRpc(
                createRpcRequest("5", RPC.botGroupsSend, {
                    groupId: group.id,
                    text: "",
                    attachments: [stagedId],
                }),
            );
            assert.equal(sendRes.ok, true);
            if (!sendRes.ok) return;
            const msg = (sendRes.result as { message: BotGroupMessage }).message;
            assert.equal(msg.attachments?.length, 1);
            assert.equal(msg.attachments?.[0]?.name, "note.txt");
            await server.dispatchRpc(
                createRpcRequest("6", RPC.botGroupsAbort, { groupId: group.id }),
            );
            await new Promise((r) => setTimeout(r, 20));
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });
});
