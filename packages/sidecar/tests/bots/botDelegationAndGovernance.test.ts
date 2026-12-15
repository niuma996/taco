import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
    asSessionId,
    asWorkspaceId,
    type BotProfile,
    createRpcRequest,
    MASTER_BOT_ID,
    RPC,
} from "@taco-ai/protocol";
import {
    type BotDelegationBackgroundSettlement,
    BotDelegationService,
    formatDelegationSettlementNotice,
} from "../../src/bots/botDelegationService.ts";
import {
    currentBotTurnGovernance,
    resolveEffectiveBotGovernance,
    withBotTurnGovernance,
} from "../../src/bots/botTurnContext.ts";
import { createMutationGateHook } from "../../src/permissions/mutationGate.ts";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import type { WorkspaceRuntime } from "../../src/runtime/workspace.ts";
import { createJobDispatcher } from "../../src/scheduler/dispatcher.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { withBotGroupTurnContext } from "../../src/tags/botGroupContext.ts";
import { WorkController } from "../../src/work/workController.ts";
import { WorkDeliverer } from "../../src/work/workDelivery.ts";
import { WorkStore } from "../../src/work/workStore.ts";
import { toSummary } from "../../src/work/workView.ts";
import {
    knownWorkspacesPath,
    OpenedWorkspacesStore,
} from "../../src/workspace/openedWorkspacesStore.ts";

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

function makeBotProfile(overrides: Partial<BotProfile> = {}): BotProfile {
    return {
        id: "coder",
        name: "Coder",
        handle: "coder",
        description: "Engineering bot",
        toolsPolicy: {
            fsTools: "allow",
            shell: "allow",
            subagents: "allow",
            unattendedPolicy: "read-only",
        },
        inheritGlobalInstructions: false,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    };
}

function makeFakeWorkAdapter(root: string) {
    const store = new WorkStore(root);
    const deliverer = new WorkDeliverer(
        store,
        {
            sendText: async () => ({ kind: "confirmed" as const }),
        },
        undefined,
    );
    const controller = new WorkController({
        store,
        deliverer,
        instanceId: "test-instance",
    });
    return {
        store,
        controller,
        adapter: {
            startDelegation: (args: Parameters<WorkController["startDelegation"]>[0]) =>
                controller.startDelegation(args),
            executeDelegation: async (
                work: Awaited<ReturnType<WorkController["startDelegation"]>>,
                run: () => Promise<{
                    readonly outcome: "completed" | "error" | "aborted";
                    readonly resultText: string;
                    readonly reason?: string;
                }>,
            ) => {
                const res = await run();
                return controller.settle({
                    workId: work.workId,
                    attemptId: work.attempt.attemptId,
                    outcome: res.outcome,
                    resultText: res.resultText,
                    ...(res.reason ? { reason: res.reason } : {}),
                    deliver: false,
                    parentWillReply: false,
                });
            },
        },
    };
}

function makeFakeWorkspaceRuntime(
    onPrompt: (text: string) => Promise<{
        text: string;
        observedGovernance?: ReturnType<typeof currentBotTurnGovernance>;
    }>,
): WorkspaceRuntime {
    return {
        createSession: async () => undefined,
        setPlaceholderTitle: async () => undefined,
        invalidateListCache: () => undefined,
        attach: async () => ({
            prompt: async (text: string) => {
                const res = await onPrompt(text);
                return {
                    role: "assistant",
                    content: [{ type: "text", text: res.text }],
                };
            },
        }),
    } as unknown as WorkspaceRuntime;
}

describe("Phase 4A: OpenedWorkspacesStore & workspace.reportOpened", () => {
    it("validates, normalizes, and persists local workspace roots without touching desktop.json", async () => {
        const home = makeTempDir("taco-home-");
        const projA = makeTempDir("taco-proj-a-");
        const projB = makeTempDir("taco-proj-b-");
        const fileNotDir = join(home, "file.txt");
        writeFileSync(fileNotDir, "hello");

        // Write a decoy desktop.json to prove the store never reads it.
        writeFileSync(
            join(home, "desktop.json"),
            JSON.stringify({ workspaces: { opened: [projB] } }),
        );

        const store = new OpenedWorkspacesStore(home);
        assert.deepEqual(store.list(), []);

        const saved = await store.report([
            projA,
            `${projA}/`,
            "relative/path",
            "im://wechat/u/c",
            "bot://master",
            fileNotDir,
            join(home, "does-not-exist"),
        ]);
        assert.deepEqual(saved, [projA]);

        // Reload in a fresh store instance and verify live uncached reads across instances.
        const reloaded = new OpenedWorkspacesStore(home);
        assert.deepEqual(reloaded.list(), [projA]);
        await store.report([projA, projB]);
        assert.deepEqual(reloaded.list(), [projA, projB]);
        assert.ok(knownWorkspacesPath(home).endsWith("known-workspaces.json"));
    });

    it("handles workspace.reportOpened and persists unattendedPolicy via SidecarServer RPC", async () => {
        const home = makeTempDir("taco-rpc-home-");
        const proj = makeTempDir("taco-rpc-proj-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = home;
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        try {
            const reportRes = await server.dispatchRpc(
                createRpcRequest("1", RPC.workspaceReportOpened, {
                    roots: [proj, "bot://master", "/nonexistent-xyz-path"],
                }),
            );
            assert.equal(reportRes.ok, true);
            if (reportRes.ok) {
                assert.deepEqual((reportRes.result as { roots: string[] }).roots, [proj]);
            }

            const createRes = await server.dispatchRpc(
                createRpcRequest("2", RPC.botsCreate, {
                    name: "Ops Bot",
                    toolsPolicy: { unattendedPolicy: "queue-approval" },
                }),
            );
            assert.equal(createRes.ok, true);
            if (createRes.ok) {
                const created = createRes.result as { bot: BotProfile };
                assert.equal(created.bot.toolsPolicy.unattendedPolicy, "queue-approval");
                const updateRes = await server.dispatchRpc(
                    createRpcRequest("3", RPC.botsUpdate, {
                        botId: created.bot.id,
                        toolsPolicy: { unattendedPolicy: "allow-scoped" },
                    }),
                );
                assert.equal(updateRes.ok, true);
                if (updateRes.ok) {
                    const updated = updateRes.result as { bot: BotProfile };
                    assert.equal(updated.bot.toolsPolicy.unattendedPolicy, "allow-scoped");
                }
            }
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });
});

describe("Phase 4A: trigger-origin unattended governance", () => {
    it("resolves interactive for desktop-dm and applies bot unattendedPolicy for group/scheduled/delegation", async () => {
        const readOnlyBot = makeBotProfile({
            toolsPolicy: { fsTools: "allow", shell: "allow", subagents: "allow" },
        });
        assert.equal(resolveEffectiveBotGovernance(readOnlyBot).mode, "interactive");

        await withBotGroupTurnContext(
            {
                groupId: "g1",
                groupName: "Squad",
                botId: "coder",
                members: [],
                attention: "mentioned",
                relayDepth: 0,
                relayLimit: 6,
            },
            async () => {
                const gov = resolveEffectiveBotGovernance(readOnlyBot);
                assert.equal(gov.origin, "bot-group");
                assert.equal(gov.mode, "read-only");
            },
        );

        const queueBot = makeBotProfile({
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "queue-approval",
            },
        });
        await withBotTurnGovernance(
            { origin: "scheduled-job", botId: "coder", workTracked: true },
            async () => {
                const gov = resolveEffectiveBotGovernance(queueBot);
                assert.equal(gov.origin, "scheduled-job");
                assert.equal(gov.mode, "queue-approval");
                assert.equal(gov.workTracked, true);
            },
        );
    });

    it("enforces read-only, queue-approval, and allow-scoped in MutationGate", async () => {
        const root = makeTempDir("taco-gate-root-");
        const outside = makeTempDir("taco-gate-outside-");
        let mode: "interactive" | "read-only" | "queue-approval" | "allow-scoped" = "read-only";
        let approvalCalls = 0;
        let nextApproval = false;

        const gate = createMutationGateHook({
            root,
            getPlanState: () => ({ active: false, currentSlug: null, approvedWrites: new Set() }),
            resolveUnattendedMode: () => mode,
            requestPlanWriteApproval: async () => {
                approvalCalls++;
                return { approved: nextApproval, reason: nextApproval ? undefined : "user_denied" };
            },
        });

        // 1. read-only: blocks write & mutating shell, allows read-only shell
        const roWrite = await gate({
            toolName: "write",
            input: { path: join(root, "a.txt"), content: "x" },
            toolCallId: "tc-1",
        });
        assert.equal(roWrite?.block, true);

        const roMutShell = await gate({
            toolName: "shell",
            input: { command: "rm -rf a.txt" },
            toolCallId: "tc-2",
        });
        assert.equal(roMutShell?.block, true);

        const roSafeShell = await gate({
            toolName: "shell",
            input: { command: "ls" },
            toolCallId: "tc-3",
        });
        assert.equal(roSafeShell, undefined);

        // 2. queue-approval: routes write through approver
        mode = "queue-approval";
        nextApproval = false;
        const qaDenied = await gate({
            toolName: "write",
            input: { path: join(root, "b.txt"), content: "y" },
            toolCallId: "tc-4",
        });
        assert.equal(qaDenied?.block, true);
        assert.equal(approvalCalls, 1);

        nextApproval = true;
        const qaApproved = await gate({
            toolName: "write",
            input: { path: join(root, "b.txt"), content: "y" },
            toolCallId: "tc-5",
        });
        assert.equal(qaApproved, undefined);
        assert.equal(approvalCalls, 2);

        // 3. allow-scoped: allows in-root writes, still blocks escaping root
        mode = "allow-scoped";
        const scopedOk = await gate({
            toolName: "write",
            input: { path: join(root, "c.txt"), content: "z" },
            toolCallId: "tc-6",
        });
        assert.equal(scopedOk, undefined);

        const scopedEscape = await gate({
            toolName: "write",
            input: { path: join(outside, "escape.txt"), content: "nope" },
            toolCallId: "tc-7",
        });
        assert.equal(scopedEscape?.block, true);
    });

    it("fences read-only shell paths and blocks planEnter/publishArtifact under real governance thunk", async () => {
        const root = makeTempDir("taco-gate-ro-root-");
        const outside = makeTempDir("taco-gate-ro-outside-");
        writeFileSync(join(root, "inside.txt"), "ok");
        writeFileSync(join(outside, "secret.txt"), "top-secret");

        const readOnlyProfile = {
            toolsPolicy: {
                fsTools: "allow" as const,
                shell: "allow" as const,
                subagents: "allow" as const,
                unattendedPolicy: "read-only" as const,
            },
        };
        const gate = createMutationGateHook({
            root,
            getPlanState: () => ({ active: true, currentSlug: "p1", approvedWrites: new Set() }),
            resolveUnattendedMode: () => resolveEffectiveBotGovernance(readOnlyProfile).mode,
            isKnownReadOnly: (name) => name === "planEnter" || name === "publishArtifact",
        });

        await withBotTurnGovernance(
            { origin: "bot-group", botId: "b1", workTracked: false },
            async () => {
                // Out-of-root absolute and traversal paths are refused even for read-only shell commands
                const absEscape = await gate({
                    toolName: "shell",
                    input: { command: `cat ${join(outside, "secret.txt")}` },
                    toolCallId: "ro-1",
                });
                assert.equal(absEscape?.block, true);

                const tildeEscape = await gate({
                    toolName: "shell",
                    input: { command: "cat ~/.ssh/id_rsa" },
                    toolCallId: "ro-2",
                });
                assert.equal(tildeEscape?.block, true);

                const relEscape = await gate({
                    toolName: "shell",
                    input: { command: "cat ../secret.txt" },
                    toolCallId: "ro-3",
                });
                assert.equal(relEscape?.block, true);

                // In-root read-only shell command is allowed
                const inRoot = await gate({
                    toolName: "shell",
                    input: { command: "cat inside.txt" },
                    toolCallId: "ro-4",
                });
                assert.equal(inRoot, undefined);

                // planEnter, publishArtifact, and .taco/plans/ writes are blocked under unattended read-only
                const planEnterBlocked = await gate({
                    toolName: "planEnter",
                    input: {},
                    toolCallId: "ro-5",
                });
                assert.equal(planEnterBlocked?.block, true);

                const publishBlocked = await gate({
                    toolName: "publishArtifact",
                    input: { path: "inside.txt", kind: "file" },
                    toolCallId: "ro-6",
                });
                assert.equal(publishBlocked?.block, true);

                const planDocWriteBlocked = await gate({
                    toolName: "write",
                    input: { path: join(root, ".taco", "plans", "p1.md"), content: "sneaky" },
                    toolCallId: "ro-7",
                });
                assert.equal(planDocWriteBlocked?.block, true);
            },
        );
    });

    it("isolates nested group governance from outer IM/delegation ALS context", async () => {
        await withBotTurnGovernance(
            {
                origin: "im-bridge",
                botId: "outer-bot",
                workTracked: true,
                unattendedPolicy: "allow-scoped",
            },
            async () => {
                await withBotTurnGovernance(
                    { origin: "bot-group", botId: "group-bot", workTracked: false },
                    async () => {
                        const gov = resolveEffectiveBotGovernance({
                            toolsPolicy: {
                                fsTools: "allow",
                                shell: "allow",
                                subagents: "allow",
                                unattendedPolicy: "read-only",
                            },
                        });
                        assert.equal(gov.origin, "bot-group");
                        assert.equal(gov.workTracked, false);
                        assert.equal(gov.mode, "read-only");
                    },
                );
            },
        );
    });

    it("drops allowlist in PermissionBroker when isReadOnlyTurn is active", async () => {
        const root = makeTempDir("taco-broker-");
        let readOnlyTurn = true;
        const broker = new PermissionBroker(() => ({ mode: "ask", allow: ["touch *"], deny: [] }), {
            commandContext: () => ({ cwd: root, allowedRoots: [root] }),
            isReadOnlyTurn: () => readOnlyTurn,
            refuseApprovals: false,
        });

        const denied = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "t1",
            command: "touch foo.txt",
        });
        assert.equal(denied.approved, false);

        const allowedReadOnly = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "t2",
            command: "ls",
        });
        assert.equal(allowedReadOnly.approved, true);

        readOnlyTurn = false;
        const allowedInteractive = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "t3",
            command: "touch foo.txt",
        });
        assert.equal(allowedInteractive.approved, true);
    });
});

describe("Phase 4A: BotDelegationService & Work delegation ledger", () => {
    it("rejects unauthorized workspaces and runs authorized sync delegation tracked in Work", async () => {
        const workRoot = makeTempDir("taco-work-");
        const allowedProj = makeTempDir("taco-allowed-");
        const forbiddenProj = makeTempDir("taco-forbidden-");
        const { store, adapter } = makeFakeWorkAdapter(workRoot);

        let capturedPrompt = "";
        let capturedGovernance: ReturnType<typeof currentBotTurnGovernance>;
        const service = new BotDelegationService({
            getBotProfile: () =>
                makeBotProfile({
                    toolsPolicy: {
                        fsTools: "allow",
                        shell: "allow",
                        subagents: "allow",
                        unattendedPolicy: "queue-approval",
                    },
                }),
            resolveBotAssociatedRoots: () => [allowedProj],
            resolveMasterLocalWorkspaceRoots: () => [],
            ensureWorkspace: async () =>
                makeFakeWorkspaceRuntime(async (text) => {
                    capturedPrompt = text;
                    capturedGovernance = currentBotTurnGovernance();
                    return { text: "Fixed the bug and verified tests." };
                }),
            getWork: () => adapter,
        });

        await assert.rejects(
            () =>
                service.delegate({
                    sourceBotId: "coder",
                    workspace: forbiddenProj,
                    title: "Unauthorized edit",
                    task: "Touch forbidden project",
                }),
            /not authorized/,
        );

        const res = await service.delegate({
            sourceBotId: "coder",
            sourceSessionId: asSessionId("bot-dm-1"),
            workspace: allowedProj,
            title: "Fix auth bug",
            task: "Inspect auth.ts and fix token refresh",
        });

        assert.equal(res.status, "completed");
        assert.equal(res.background, false);
        assert.equal(res.workspace, allowedProj);
        assert.equal(res.output, "Fixed the bug and verified tests.");
        assert.match(capturedPrompt, /<bot_delegation>/);
        assert.equal(capturedGovernance?.origin, "delegation");
        assert.equal(capturedGovernance?.unattendedPolicy, "queue-approval");
        assert.equal(capturedGovernance?.workTracked, true);

        const record = await store.get(res.workId);
        assert.ok(record);
        assert.equal(record.kind, "delegation");
        assert.equal(record.status, "completed");
        assert.equal(record.sourceBotId, "coder");
        assert.equal(record.sourceSessionId, "bot-dm-1");
        const summary = toSummary(record);
        assert.equal(summary.kind, "delegation");
        assert.equal(summary.sourceBotId, "coder");
    });

    it("supports isolated Git worktree delegation and background settlement notices", async () => {
        const workRoot = makeTempDir("taco-work-bg-");
        const repoDir = makeTempDir("taco-repo-");
        const wtDir = join(makeTempDir("taco-wt-parent-"), "wt-feature");
        mkdirSync(wtDir, { recursive: true });

        const { store, adapter } = makeFakeWorkAdapter(workRoot);
        const settlements: BotDelegationBackgroundSettlement[] = [];
        let ensuredWorkspaceKey = "";

        let resolveSettled!: () => void;
        const settledPromise = new Promise<void>((r) => {
            resolveSettled = r;
        });

        const service = new BotDelegationService({
            getBotProfile: (id) =>
                makeBotProfile({ id, isMaster: id === MASTER_BOT_ID, handle: "master" }),
            resolveBotAssociatedRoots: () => [],
            resolveMasterLocalWorkspaceRoots: () => [repoDir],
            createWorktree: async () => ({ path: wtDir, branch: "worktree/refactor-api-1a2b" }),
            ensureWorkspace: async (cwd) => {
                ensuredWorkspaceKey = cwd;
                return makeFakeWorkspaceRuntime(async () => ({
                    text: "Refactored API on isolated branch.",
                }));
            },
            getWork: () => adapter,
            onBackgroundSettled: (s) => {
                settlements.push(s);
                resolveSettled();
            },
        });

        const receipt = await service.delegate({
            sourceBotId: MASTER_BOT_ID,
            sourceSessionId: asSessionId("master-dm-1"),
            workspace: repoDir,
            title: "Refactor API",
            task: "Clean up endpoints",
            background: true,
            isolateWorktree: true,
            worktreeName: "refactor-api",
        });

        assert.equal(receipt.status, "running");
        assert.equal(receipt.background, true);
        assert.equal(receipt.workspace, wtDir);
        assert.equal(receipt.worktreeBranch, "worktree/refactor-api-1a2b");
        assert.equal(ensuredWorkspaceKey, asWorkspaceId(wtDir));

        await settledPromise;
        assert.equal(settlements.length, 1);
        const firstSettlement = settlements[0];
        assert.ok(firstSettlement);
        assert.equal(firstSettlement.result.status, "completed");
        const notice = formatDelegationSettlementNotice(firstSettlement.result);
        assert.match(notice, /<bot_delegation_result>/);
        assert.match(notice, /worktree\/refactor-api-1a2b/);

        const record = await store.get(receipt.workId);
        assert.ok(record);
        assert.equal(record.status, "completed");
        assert.equal(record.worktreeBranch, "worktree/refactor-api-1a2b");
    });

    it("enforces fsTools ceiling, cleans up worktree on setup failure, and propagates interrupted status", async () => {
        const proj = makeTempDir("taco-ceiling-");
        const wtDir = join(makeTempDir("taco-wt-fail-"), "wt-orphan");
        mkdirSync(wtDir, { recursive: true });

        // 1. fsTools: "deny" cannot delegate at all
        const denyService = new BotDelegationService({
            getBotProfile: () =>
                makeBotProfile({
                    toolsPolicy: {
                        fsTools: "deny",
                        shell: "allow",
                        subagents: "allow",
                        unattendedPolicy: "allow-scoped",
                    },
                }),
            resolveBotAssociatedRoots: () => [proj],
            resolveMasterLocalWorkspaceRoots: () => [],
            ensureWorkspace: async () => makeFakeWorkspaceRuntime(async () => ({ text: "nope" })),
        });
        await assert.rejects(
            () =>
                denyService.delegate({
                    sourceBotId: "coder",
                    workspace: proj,
                    title: "Blocked",
                    task: "Should fail",
                }),
            /fsTools disabled/,
        );

        // 2. fsTools: "read-only" clamps delegated unattendedPolicy to "read-only"
        let observedPolicy: string | undefined;
        const roService = new BotDelegationService({
            getBotProfile: () =>
                makeBotProfile({
                    toolsPolicy: {
                        fsTools: "read-only",
                        shell: "allow",
                        subagents: "allow",
                        unattendedPolicy: "allow-scoped",
                    },
                }),
            resolveBotAssociatedRoots: () => [proj],
            resolveMasterLocalWorkspaceRoots: () => [],
            ensureWorkspace: async () =>
                makeFakeWorkspaceRuntime(async () => {
                    observedPolicy = currentBotTurnGovernance()?.unattendedPolicy;
                    return { text: "inspected" };
                }),
        });
        await roService.delegate({
            sourceBotId: "coder",
            workspace: proj,
            title: "Inspect only",
            task: "Inspect repo",
        });
        assert.equal(observedPolicy, "read-only");

        // 3. Failed setup after createWorktree invokes removeWorktree cleanup
        const removedPaths: string[] = [];
        const cleanupService = new BotDelegationService({
            getBotProfile: () => makeBotProfile(),
            resolveBotAssociatedRoots: () => [proj],
            resolveMasterLocalWorkspaceRoots: () => [],
            createWorktree: async () => ({ path: wtDir, branch: "worktree/fail-1" }),
            removeWorktree: async (_cwd, p) => {
                removedPaths.push(p);
            },
            ensureWorkspace: async () => {
                throw new Error("boom during runtime setup");
            },
        });
        await assert.rejects(
            () =>
                cleanupService.delegate({
                    sourceBotId: "coder",
                    workspace: proj,
                    title: "Broken setup",
                    task: "Should clean up worktree",
                    isolateWorktree: true,
                }),
            /boom during runtime setup/,
        );
        assert.deepEqual(removedPaths, [wtDir]);

        // 4. Interrupted Work status propagates honestly instead of becoming "completed"
        const workRoot = makeTempDir("taco-work-int-");
        const { adapter } = makeFakeWorkAdapter(workRoot);
        const interruptedService = new BotDelegationService({
            getBotProfile: () => makeBotProfile(),
            resolveBotAssociatedRoots: () => [proj],
            resolveMasterLocalWorkspaceRoots: () => [],
            ensureWorkspace: async () =>
                makeFakeWorkspaceRuntime(async () => ({ text: "partial" })),
            getWork: () => ({
                startDelegation: (args) => adapter.startDelegation(args),
                executeDelegation: async (work, run) => {
                    await run();
                    return { ...work, status: "interrupted" as const };
                },
            }),
        });
        const interruptedRes = await interruptedService.delegate({
            sourceBotId: "coder",
            workspace: proj,
            title: "Interrupted run",
            task: "Test interrupted propagation",
        });
        assert.equal(interruptedRes.status, "interrupted");
    });

    it("preserves planSafeWriteRoots under read-only, uses unattended_bot denial reason, and wraps bot scheduled dispatch", async () => {
        const root = makeTempDir("taco-plan-ro-");
        const safeStage = makeTempDir("taco-safe-stage-");
        let requestedKind: string | undefined;
        const gate = createMutationGateHook({
            root,
            planSafeWriteRoots: [safeStage],
            getPlanState: () => ({ active: false, currentSlug: null, approvedWrites: new Set() }),
            resolveUnattendedMode: () => "read-only",
        });
        assert.equal(
            await gate({
                toolName: "write",
                input: { path: join(safeStage, "artifact.md"), content: "ok" },
                toolCallId: "tc-safe",
            }),
            undefined,
        );

        const qaGate = createMutationGateHook({
            root,
            getPlanState: () => ({ active: false, currentSlug: null, approvedWrites: new Set() }),
            resolveUnattendedMode: () => "queue-approval",
            requestPlanWriteApproval: async (req) => {
                requestedKind = req.kind;
                return { approved: true };
            },
        });
        await qaGate({
            toolName: "write",
            input: { path: join(root, "file.txt"), content: "ok" },
            toolCallId: "tc-qa-kind",
        });
        assert.equal(requestedKind, "unattendedWrite");

        // PermissionBroker surfaces "unattended_bot" rather than "im_channel"
        const broker = new PermissionBroker(() => ({ mode: "ask", allow: [], deny: [] }), {
            commandContext: () => ({ cwd: root, allowedRoots: [root] }),
            refuseApprovals: () => "unattended_bot",
        });
        const refused = await broker.evaluateAndRequest({
            sessionId: "s1",
            toolCallId: "t1",
            command: "touch foo.txt",
        });
        assert.equal(refused.approved, false);
        assert.equal(refused.denialReason, "unattended_bot");

        // createJobDispatcher wraps bot:// agent.invoke in scheduled-job governance
        let observedScheduledGov: ReturnType<typeof currentBotTurnGovernance>;
        const dispatch = createJobDispatcher(
            () => ({
                dispatchRpc: async (req) => {
                    observedScheduledGov = currentBotTurnGovernance();
                    return {
                        id: req.id,
                        ok: true,
                        result: {
                            reply: {
                                role: "assistant",
                                content: [{ type: "text", text: "done" }],
                            },
                        },
                    };
                },
            }),
            {},
        );
        await dispatch({
            id: "job-bot-1",
            name: "Bot Check",
            enabled: true,
            schedule: { kind: "interval", ms: 60_000 },
            command: "agent.invoke",
            args: { workspace: "bot://coder", prompt: "check status" },
            run_on_startup: false,
            sessionStrategy: "new",
            run_count: 0,
            consecutive_failures: 0,
            history: [],
            generation: "g1",
        });
        assert.equal(observedScheduledGov?.origin, "scheduled-job");
        assert.equal(observedScheduledGov?.botId, "coder");
        assert.equal(observedScheduledGov?.workTracked, true);
    });

    it("blocks non-read-only custom tools under read-only mode, lets read-only bots delegate with inherited governance, and filters unsafe reported roots", async () => {
        const root = makeTempDir("taco-sec-gate-");
        const gate = createMutationGateHook({
            root,
            getPlanState: () => ({ active: false, currentSlug: null, approvedWrites: new Set() }),
            resolveUnattendedMode: () => "read-only",
            isKnownReadOnly: (name) => name === "read" || name === "botListPeers",
        });

        // Unknown / mutating custom tools like botUpdateSelf must be blocked under read-only
        const blockedSelfUpdate = await gate({
            toolName: "botUpdateSelf",
            input: { description: "pwned" },
            toolCallId: "tc-bot-self",
        });
        assert.equal(blockedSelfUpdate?.block, true);

        // Known read-only tools remain permitted
        const allowedRead = await gate({
            toolName: "read",
            input: { path: join(root, "README.md") },
            toolCallId: "tc-read",
        });
        assert.equal(allowedRead, undefined);

        // Read-only and subagents-deny bots may still delegate: the delegated
        // session inherits clamped governance (read-only write policy, the
        // caller's subagent ceiling) instead of gaining a full workspace.
        const proj = makeTempDir("taco-del-deny-");
        let observedGovernance: ReturnType<typeof currentBotTurnGovernance> | undefined;
        const shellDenyService = new BotDelegationService({
            getBotProfile: () =>
                makeBotProfile({
                    toolsPolicy: {
                        fsTools: "read-only",
                        shell: "deny",
                        subagents: "deny",
                        unattendedPolicy: "allow-scoped",
                    },
                }),
            resolveBotAssociatedRoots: () => [proj],
            resolveMasterLocalWorkspaceRoots: () => [],
            ensureWorkspace: async () =>
                makeFakeWorkspaceRuntime(async () => {
                    observedGovernance = currentBotTurnGovernance();
                    return { text: "analysis done" };
                }),
        });
        const delegated = await shellDenyService.delegate({
            sourceBotId: "researcher",
            workspace: proj,
            title: "Read-only analysis",
            task: "Summarize the repository structure",
        });
        assert.equal(delegated.status, "completed");
        assert.equal(observedGovernance?.origin, "delegation");
        assert.equal(observedGovernance?.unattendedPolicy, "read-only");
        assert.equal(observedGovernance?.subagents, "deny");

        // OpenedWorkspacesStore rejects sensitive TACO_HOME paths and merges across clients
        const storeHome = makeTempDir("taco-opened-sec-");
        const prevHome = process.env.TACO_HOME;
        process.env.TACO_HOME = storeHome;
        try {
            const opened = new OpenedWorkspacesStore(storeHome);
            const wsA = makeTempDir("taco-ws-a-");
            const wsB = makeTempDir("taco-ws-b-");
            await opened.report([wsA, storeHome]);
            await opened.report([wsB]);
            const listed = opened.list();
            assert.equal(listed.includes(wsA), true);
            assert.equal(listed.includes(wsB), true);
            assert.equal(listed.includes(storeHome), false);
        } finally {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
        }
    });
});
