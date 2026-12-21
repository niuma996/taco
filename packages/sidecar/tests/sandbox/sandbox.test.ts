import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { asSessionId } from "@taco-ai/protocol";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import type { SessionTaskState } from "../../src/runtime/session/sessionTaskState.ts";
import { prepareChildAttach } from "../../src/runtime/subagent/childAttach.ts";
import {
    canonicalizeSandboxPath,
    resolveTacoDeniedPaths,
    resolveTacoHomeReadOnlyDirs,
    resolveToolchainCacheRoots,
} from "../../src/sandbox/paths.ts";
import { resolveWorkspaceSandboxPolicy } from "../../src/sandbox/policyResolver.ts";
import { defaultSandboxManager, SandboxManager } from "../../src/sandbox/sandboxManager.ts";
import {
    buildBwrapArgs,
    createLinuxBwrapStrategy,
} from "../../src/sandbox/strategies/linuxBwrap.ts";
import {
    buildSeatbeltProfile,
    createMacOsSeatbeltStrategy,
    escapeSbplString,
} from "../../src/sandbox/strategies/macosSeatbelt.ts";
import { createNoopStrategy } from "../../src/sandbox/strategies/noop.ts";
import { createWindowsFallbackStrategy } from "../../src/sandbox/strategies/windowsFallback.ts";
import type { SandboxPolicy, SandboxStrategy, SpawnSpec } from "../../src/sandbox/types.ts";
import { runShell } from "../../src/tools/shell.ts";
import { createShellTool } from "../../src/tools/shellTool.ts";
import { invokeTool } from "../_helpers/invokeTool.ts";
import { createTestWorkspace } from "../_helpers/testWorkspace.ts";

function makePolicy(overrides: Partial<SandboxPolicy> = {}): SandboxPolicy {
    return {
        enabled: true,
        cwd: "/home/user/project",
        writableRoots: ["/home/user/project", "/tmp"],
        denyReadFiles: ["/home/user/.taco/taco.json", "/home/user/.taco/desktop.json"],
        denyReadDirs: ["/home/user/.taco/channels", "/home/user/.taco/signing"],
        readOnly: false,
        network: "allow",
        ...overrides,
    };
}

function makeSpec(overrides: Partial<SpawnSpec> = {}): SpawnSpec {
    return {
        command: "echo hi",
        args: null,
        cwd: "/home/user/project",
        env: {},
        ...overrides,
    };
}

function restoreDefaultPlatformStrategy(): void {
    const strategy =
        process.platform === "darwin"
            ? createMacOsSeatbeltStrategy()
            : process.platform === "linux"
              ? createLinuxBwrapStrategy()
              : process.platform === "win32"
                ? createWindowsFallbackStrategy()
                : createNoopStrategy("platform_unsupported");
    defaultSandboxManager.registerStrategy(process.platform, strategy);
    defaultSandboxManager.resetProbeCache();
}

describe("buildSeatbeltProfile", () => {
    it("allows writes only to writableRoots and denies credentials at the end", () => {
        const profile = buildSeatbeltProfile(
            makePolicy({
                writableRoots: ["/home/user/project", '/home/user/quote"dir', "/home/user/project"],
            }),
        );
        const allowWriteIdx = profile.indexOf('(subpath "/home/user/project")');
        const denyFilesIdx = profile.indexOf("(deny file-read-data file-write*");
        const denyTacoJsonIdx = profile.indexOf('(literal "/home/user/.taco/taco.json")');
        const denyChannelsIdx = profile.indexOf('(subpath "/home/user/.taco/channels")');

        assert.ok(allowWriteIdx > 0);
        assert.ok(profile.includes('(subpath "/home/user/quote\\"dir")'));
        assert.equal(profile.match(/subpath "\/home\/user\/project"/g)?.length, 1);
        assert.ok(denyFilesIdx > allowWriteIdx);
        assert.ok(denyTacoJsonIdx > denyFilesIdx);
        assert.ok(denyChannelsIdx > denyFilesIdx);
    });

    it("omits workspace writableRoots in readOnly mode and blocks network when denied", () => {
        const profile = buildSeatbeltProfile(makePolicy({ readOnly: true, network: "deny" }));
        assert.ok(!profile.includes('(subpath "/home/user/project")'));
        assert.ok(profile.includes("(deny network*)"));
        assert.ok(profile.includes('(literal "/home/user/.taco/taco.json")'));
    });

    it("rejects control characters in SBPL paths", () => {
        assert.throws(() => escapeSbplString("/tmp/bad\npath"), /control characters/);
        assert.throws(() => escapeSbplString("/tmp/bad\0path"), /control characters/);
    });
});

describe("buildBwrapArgs", () => {
    it("isolates namespaces, binds roots parent-first, locks $TACO_HOME read-only, and masks credentials last", () => {
        const existing = new Set([
            "/home/user",
            "/home/user/.taco",
            "/home/user/.taco/skills",
            "/home/user/.taco/taco.json",
            "/home/user/.taco/channels",
        ]);
        const args = buildBwrapArgs(
            makeSpec({ cwd: "/home/user" }),
            makePolicy({
                writableRoots: ["/home/user/.taco/skills", "/home/user/missing", "/home/user"],
                readOnlyDirs: ["/home/user/.taco"],
                network: "deny",
            }),
            (p) => existing.has(p),
        );

        assert.deepEqual(args.slice(0, 12), [
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--die-with-parent",
            "--unshare-net",
        ]);
        assert.ok(!args.includes("/home/user/missing"));

        const homeBindIdx = args.indexOf("/home/user");
        const tacoRoIdx = args.indexOf("/home/user/.taco");
        const skillsBindIdx = args.indexOf("/home/user/.taco/skills");
        const channelsMaskIdx = args.indexOf("/home/user/.taco/channels");
        const fileMaskIdx = args.indexOf("/home/user/.taco/taco.json");
        assert.ok(homeBindIdx < tacoRoIdx);
        assert.equal(args[tacoRoIdx - 1], "--ro-bind");
        assert.ok(tacoRoIdx < skillsBindIdx);
        assert.equal(args[skillsBindIdx - 1], "--bind");
        assert.ok(channelsMaskIdx > skillsBindIdx);
        assert.ok(fileMaskIdx > skillsBindIdx);
        assert.equal(args[channelsMaskIdx - 1], "--tmpfs");
        assert.equal(args[fileMaskIdx - 2], "--ro-bind");
        assert.equal(args[fileMaskIdx - 1], "/dev/null");
        assert.equal(args[fileMaskIdx], "/home/user/.taco/taco.json");
    });

    it("keeps root read-only without mounting tmpfs over /tmp in readOnly mode", () => {
        const args = buildBwrapArgs(
            makeSpec({ cwd: "/tmp/ws" }),
            makePolicy({ readOnly: true }),
            () => true,
        );
        assert.ok(!args.includes("--bind"));
        const tmpIdx = args.indexOf("--tmpfs");
        assert.ok(tmpIdx >= 0);
        // Only denyReadDirs should mount --tmpfs; /tmp itself must stay untouched.
        assert.notEqual(args[tmpIdx + 1], "/tmp");
    });

    it("reports bwrap_not_found and bwrap_userns_blocked distinctly", async () => {
        const missing = createLinuxBwrapStrategy({ resolveBinary: () => undefined });
        assert.deepEqual(await missing.probe(), {
            backend: "bwrap",
            available: false,
            reason: "bwrap_not_found",
        });

        const blocked = createLinuxBwrapStrategy({
            resolveBinary: () => "/usr/bin/bwrap",
            runProbe: async () => ({ ok: false, detail: "setting up uid map: Permission denied" }),
        });
        assert.deepEqual(await blocked.probe(), {
            backend: "bwrap",
            available: false,
            reason: "bwrap_userns_blocked",
            detail: "setting up uid map: Permission denied",
        });
    });
});

describe("resolveWorkspaceSandboxPolicy", () => {
    it("resolves defaults, toolchain caches, readOnly modes, master/staging roots, and live toggle", () => {
        const root = mkdtempSync(join(tmpdir(), "taco-sandbox-policy-"));
        try {
            const ws = join(root, "workspace");
            const extra = join(root, "extra");
            const fakeHome = join(root, "taco-home");
            const fakeUserHome = join(root, "user-home");
            const staging = join(fakeHome, "artifact-staging", "s1");
            mkdirSync(ws, { recursive: true });
            mkdirSync(extra, { recursive: true });
            mkdirSync(fakeHome, { recursive: true });
            mkdirSync(fakeUserHome, { recursive: true });

            assert.ok(
                resolveToolchainCacheRoots(fakeUserHome, "darwin").every(
                    (p) => !p.includes(".config") && !p.includes(".ssh"),
                ),
            );
            assert.ok(
                resolveToolchainCacheRoots(fakeUserHome, "linux").includes(
                    join(fakeUserHome, ".local", "share", "pnpm"),
                ),
            );

            let enabled = true;
            const localMain = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                executionCwd: ws,
                getAssociatedRoots: () => [extra],
                sessionKind: "main",
                isIm: false,
                artifactStagingDir: staging,
                home: fakeHome,
                userHome: fakeUserHome,
                platform: "darwin",
                readConfig: () => ({
                    sandbox: { enabled },
                    commandPermissions: { mode: "ask", allowedDirectories: [] },
                }),
            });
            assert.equal(localMain.enabled, true);
            assert.equal(localMain.readOnly, false);
            assert.ok(localMain.writableRoots.includes(canonicalizeSandboxPath(ws) ?? ws));
            assert.ok(localMain.writableRoots.includes(canonicalizeSandboxPath(extra) ?? extra));
            assert.ok(
                localMain.writableRoots.includes(canonicalizeSandboxPath(staging) ?? staging),
            );
            assert.ok(
                localMain.writableRoots.includes(
                    canonicalizeSandboxPath(join(fakeUserHome, ".npm")) ?? "",
                ),
            );
            assert.deepEqual(localMain.readOnlyDirs, resolveTacoHomeReadOnlyDirs(fakeHome));
            const denied = resolveTacoDeniedPaths(fakeHome);
            assert.ok(localMain.denyReadFiles.includes(denied.files[0] ?? ""));
            assert.ok(localMain.denyReadDirs.includes(denied.dirs[0] ?? ""));

            const masterBot = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                sessionKind: "main",
                isIm: false,
                isBotScope: true,
                isMasterBot: () => true,
                home: fakeHome,
                userHome: fakeUserHome,
                platform: "linux",
                readConfig: () => ({}),
            });
            assert.ok(
                masterBot.writableRoots.includes(
                    canonicalizeSandboxPath(join(fakeHome, "memory")) ?? "",
                ),
            );
            assert.ok(
                masterBot.writableRoots.includes(
                    canonicalizeSandboxPath(join(fakeUserHome, ".cache")) ?? "",
                ),
            );

            const imPolicy = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                executionCwd: ws,
                sessionKind: "main",
                isIm: true,
                home: fakeHome,
                userHome: fakeUserHome,
                platform: "darwin",
                readConfig: () => ({}),
            });
            assert.equal(imPolicy.enabled, true);
            assert.ok(
                !imPolicy.writableRoots.includes(
                    canonicalizeSandboxPath(join(fakeHome, "skills")) ?? "",
                ),
            );
            assert.ok(
                !imPolicy.writableRoots.includes(
                    canonicalizeSandboxPath(join(fakeUserHome, ".npm")) ?? "",
                ),
            );

            const planPolicy = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                isPlanActive: () => true,
                home: fakeHome,
                userHome: fakeUserHome,
                readConfig: () => ({}),
            });
            assert.equal(planPolicy.readOnly, true);
            assert.deepEqual(planPolicy.writableRoots, []);

            const readOnlyTurnPolicy = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                isReadOnlyTurn: () => true,
                home: fakeHome,
                userHome: fakeUserHome,
                readConfig: () => ({}),
            });
            assert.equal(readOnlyTurnPolicy.readOnly, true);
            assert.deepEqual(readOnlyTurnPolicy.writableRoots, []);

            enabled = false;
            const disabled = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                home: fakeHome,
                userHome: fakeUserHome,
                readConfig: () => ({ sandbox: { enabled } }),
            });
            assert.equal(disabled.enabled, false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("SandboxManager and runShell integration", () => {
    it("falls back honestly on Windows, skips when disabled, and retries failed probes after TTL", async () => {
        const winManager = new SandboxManager("win32", { win32: createWindowsFallbackStrategy() });
        assert.deepEqual(await winManager.getStatus(), {
            backend: "none",
            available: false,
            reason: "windows_unsupported",
        });
        assert.equal((await winManager.wrap(makeSpec(), makePolicy())).applied, false);

        const manager = new SandboxManager(process.platform, {
            [process.platform]: createNoopStrategy("disabled"),
        });
        assert.equal(
            (await manager.wrap(makeSpec(), makePolicy({ enabled: false }))).applied,
            false,
        );

        let probes = 0;
        const flakyStrategy: SandboxStrategy = {
            id: "bwrap",
            async probe() {
                probes++;
                return probes === 1
                    ? { backend: "bwrap", available: false, reason: "bwrap_not_found" }
                    : { backend: "bwrap", available: true };
            },
            async wrap(spec) {
                return { applied: true, backend: "bwrap", spec };
            },
        };
        const ttlManager = new SandboxManager("linux", { linux: flakyStrategy }, 25);
        assert.equal((await ttlManager.getStatus()).available, false);
        assert.equal((await ttlManager.getStatus()).available, false);
        assert.equal(probes, 1);

        await delay(40);
        assert.equal((await ttlManager.getStatus()).available, true);
        assert.equal(probes, 2);
        // Successful probe stays cached beyond TTL.
        await delay(40);
        assert.equal((await ttlManager.getStatus()).available, true);
        assert.equal(probes, 2);
    });

    it("appends sandbox hint on permission error and kills wrapped grandchildren on abort", async () => {
        const posixOnly = process.platform === "win32" ? "requires POSIX sh" : false;
        const passThroughWrap: SandboxStrategy = {
            id: "seatbelt",
            async probe() {
                return { backend: "seatbelt", available: true };
            },
            async wrap(spec) {
                return {
                    applied: true,
                    backend: "seatbelt",
                    spec: {
                        command: "/bin/sh",
                        args: ["-c", spec.command],
                        cwd: spec.cwd,
                        env: spec.env,
                    },
                };
            },
        };
        const manager = new SandboxManager(process.platform, {
            [process.platform]: passThroughWrap,
        });

        const denied = await runShell("echo 'Operation not permitted' >&2; exit 1", null, {
            cwd: tmpdir(),
            sandbox: { manager, policy: makePolicy() },
        });
        assert.equal(denied.isError, true);
        assert.match(
            denied.content[0]?.text ?? "",
            /\[sandbox: command failed under OS command sandbox/,
        );

        if (posixOnly) return;
        const controller = new AbortController();
        const startedAt = Date.now();
        const pending = runShell("trap '' TERM; sleep 30 & wait", null, {
            cwd: tmpdir(),
            signal: controller.signal,
            sigkillDelayMs: 50,
            sandbox: { manager, policy: makePolicy() },
        });
        setTimeout(() => controller.abort(), 50);
        const aborted = await pending;
        assert.equal(aborted.details.interrupted, true);
        assert.ok(Date.now() - startedAt < 5_000, "wrapped grandchild should be killed promptly");
    });

    it("threads resolveSandbox through createShellTool dynamically", async () => {
        let wrapCalls = 0;
        let enabled = true;
        const strategy: SandboxStrategy = {
            id: "seatbelt",
            async probe() {
                return { backend: "seatbelt", available: true };
            },
            async wrap(spec) {
                wrapCalls++;
                return { applied: true, backend: "seatbelt", spec };
            },
        };
        const manager = new SandboxManager(process.platform, { [process.platform]: strategy });
        const tool = createShellTool({
            resolveSandbox: (ctx) => ({
                manager,
                policy: makePolicy({ enabled, cwd: ctx.env.cwd }),
            }),
        });
        const env = new NodeExecutionEnv({ cwd: tmpdir() });
        await invokeTool(tool, { command: "echo first" }, { env });
        assert.equal(wrapCalls, 1);

        enabled = false;
        await invokeTool(tool, { command: "echo second" }, { env });
        assert.equal(wrapCalls, 1);
    });

    it("wires WorkspaceRuntime and read-only explorer childAttach to defaultSandboxManager", async () => {
        const seen: SandboxPolicy[] = [];
        const spyStrategy: SandboxStrategy = {
            id: "seatbelt",
            async probe() {
                return { backend: "seatbelt", available: true };
            },
            async wrap(spec, policy) {
                seen.push(policy);
                return { applied: true, backend: "seatbelt", spec };
            },
        };
        defaultSandboxManager.registerStrategy(process.platform, spyStrategy);
        const tw = createTestWorkspace({ prefix: "sandbox-wire" });
        const autoApprove = (req: { requestId: string }) => {
            setImmediate(() => tw.ws.permissionBroker.resolve(req.requestId, true, "once"));
        };
        tw.ws.permissionBroker.on("requested", autoApprove);
        try {
            const taskState: SessionTaskState = {
                taskStore: { currentListId: null, lists: new Map() },
                planState: { active: false, currentSlug: null },
                tasksDir: tw.sessionsRoot,
            };
            const mainShell = tw.ws
                .refreshToolset(asSessionId("sandbox-main"), taskState)
                .find((t) => t.name === "shell");
            assert.ok(mainShell);
            await invokeTool(
                mainShell,
                { command: "echo ws" },
                { env: new NodeExecutionEnv({ cwd: tw.cwd }) },
            );
            assert.equal(seen.length, 1);
            assert.equal(seen[0]?.readOnly, false);
            assert.ok(seen[0]?.writableRoots.includes(canonicalizeSandboxPath(tw.cwd) ?? tw.cwd));

            taskState.planState.active = true;
            await invokeTool(
                mainShell,
                { command: "echo plan" },
                { env: new NodeExecutionEnv({ cwd: tw.cwd }) },
            );
            assert.equal(seen.length, 2);
            assert.equal(seen[1]?.readOnly, true);
            assert.deepEqual(seen[1]?.writableRoots, []);

            const prepared = await prepareChildAttach(
                {
                    toolsForChildSession: async () => ({
                        tools: [mainShell],
                        taskState,
                    }),
                    systemPromptContributors: [],
                    projectContext: "",
                    hideWorkspacePath: false,
                    getParentInstructionsBlock: () => "",
                },
                {
                    sessionId: asSessionId("sandbox-explorer"),
                    agentType: "explorer",
                    childDepth: 1,
                    allowedTools: [mainShell],
                    modelIdentity: undefined,
                },
            );
            const explorerShell = prepared.tools.find((t) => t.name === "shell");
            assert.ok(explorerShell);
            await invokeTool(
                explorerShell,
                { command: "pwd" },
                { env: new NodeExecutionEnv({ cwd: tw.cwd }) },
            );
            assert.equal(seen.length, 3);
            assert.equal(seen[2]?.readOnly, true);
            assert.deepEqual(seen[2]?.writableRoots, []);
        } finally {
            tw.ws.permissionBroker.off("requested", autoApprove);
            await tw.cleanup();
            restoreDefaultPlatformStrategy();
        }
    });
});

if (process.platform === "darwin") {
    const seatbeltStatus = await createMacOsSeatbeltStrategy().probe();
    const skipReason = seatbeltStatus.available
        ? false
        : `nested sandbox-exec unavailable: ${seatbeltStatus.detail ?? seatbeltStatus.reason}`;

    describe("macOS Seatbelt live kernel enforcement", { skip: skipReason }, () => {
        it("allows writes inside workspace/tmpdir, blocks outside writes and credential reads, and enforces readOnly", async () => {
            const root = mkdtempSync(join(tmpdir(), "taco-seatbelt-live-"));
            const workspaceDir = join(root, "ws");
            const outsideDir = join(root, "outside");
            const fakeHome = join(root, "taco-home");
            const channelsDir = join(fakeHome, "channels");
            mkdirSync(workspaceDir, { recursive: true });
            mkdirSync(outsideDir, { recursive: true });
            mkdirSync(channelsDir, { recursive: true });
            writeFileSync(join(fakeHome, "taco.json"), '{"apiKeys":{"openai":"sk-secret"}}');
            writeFileSync(join(channelsDir, "bot.json"), '{"token":"secret"}');

            const manager = new SandboxManager("darwin", {
                darwin: createMacOsSeatbeltStrategy(),
            });
            try {
                const policy = resolveWorkspaceSandboxPolicy({
                    cwd: workspaceDir,
                    executionCwd: workspaceDir,
                    home: fakeHome,
                    readConfig: () => ({ sandbox: { enabled: true } }),
                });

                const okWrite = await runShell(
                    'echo ok > inside.txt && echo tmp > "$TMPDIR/taco-sb-ok.txt" 2>/dev/null || echo tmp > /tmp/taco-sb-ok.txt',
                    null,
                    { cwd: workspaceDir, sandbox: { manager, policy } },
                );
                assert.equal(okWrite.isError, false, okWrite.content[0]?.text);
                assert.equal(readFileSync(join(workspaceDir, "inside.txt"), "utf8").trim(), "ok");

                // Scope strictly to workspaceDir to verify kernel blocking even inside os.tmpdir().
                const strictWorkspacePolicy: SandboxPolicy = {
                    ...policy,
                    writableRoots: [canonicalizeSandboxPath(workspaceDir) ?? workspaceDir],
                };
                const blockedWrite = await runShell(
                    `touch "${join(outsideDir, "escape.txt")}"`,
                    null,
                    {
                        cwd: workspaceDir,
                        sandbox: { manager, policy: strictWorkspacePolicy },
                    },
                );
                assert.equal(blockedWrite.isError, true);
                assert.match(
                    blockedWrite.content[0]?.text ?? "",
                    /\[sandbox: command failed under OS command sandbox/,
                );

                // Even though fakeHome resides under os.tmpdir(), trailing deny rules must win.
                const blockedSecret = await runShell(`cat "${join(fakeHome, "taco.json")}"`, null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy },
                });
                assert.equal(blockedSecret.isError, true);
                assert.ok(!blockedSecret.content[0]?.text.includes("sk-secret"));

                const blockedChannels = await runShell(`ls "${channelsDir}"`, null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy },
                });
                assert.equal(blockedChannels.isError, true);

                const readOnlyPolicy = resolveWorkspaceSandboxPolicy({
                    cwd: workspaceDir,
                    executionCwd: workspaceDir,
                    home: fakeHome,
                    forceReadOnly: true,
                    readConfig: () => ({ sandbox: { enabled: true } }),
                });
                const blockedRo = await runShell("echo nope > ro.txt", null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy: readOnlyPolicy },
                });
                assert.equal(blockedRo.isError, true);
                assert.match(
                    blockedRo.content[0]?.text ?? "",
                    /\[sandbox: command failed under OS command sandbox/,
                );
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
}

if (process.platform === "linux") {
    const bwrapStatus = await createLinuxBwrapStrategy().probe();
    const skipReason = bwrapStatus.available
        ? false
        : `bwrap unavailable: ${bwrapStatus.detail ?? bwrapStatus.reason}`;

    describe("Linux bwrap live kernel enforcement", { skip: skipReason }, () => {
        it("isolates PID namespace, keeps /tmp workspace intact in readOnly, blocks outside writes, and masks credentials", async () => {
            const root = mkdtempSync(join(tmpdir(), "taco-bwrap-live-"));
            const workspaceDir = join(root, "ws");
            const outsideDir = join(root, "outside");
            const fakeHome = join(root, "taco-home");
            const channelsDir = join(fakeHome, "channels");
            mkdirSync(workspaceDir, { recursive: true });
            mkdirSync(outsideDir, { recursive: true });
            mkdirSync(channelsDir, { recursive: true });
            writeFileSync(join(fakeHome, "taco.json"), '{"apiKeys":{"openai":"sk-secret"}}');
            writeFileSync(join(channelsDir, "bot.json"), '{"token":"secret"}');

            const manager = new SandboxManager("linux", {
                linux: createLinuxBwrapStrategy(),
            });
            try {
                const policy = resolveWorkspaceSandboxPolicy({
                    cwd: workspaceDir,
                    executionCwd: workspaceDir,
                    home: fakeHome,
                    readConfig: () => ({ sandbox: { enabled: true } }),
                });

                const okWrite = await runShell("echo ok > inside.txt", null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy },
                });
                assert.equal(okWrite.isError, false, okWrite.content[0]?.text);
                assert.equal(readFileSync(join(workspaceDir, "inside.txt"), "utf8").trim(), "ok");

                const hiddenPid = await runShell(
                    `test ! -e /proc/${process.pid} && echo isolated`,
                    null,
                    { cwd: workspaceDir, sandbox: { manager, policy } },
                );
                assert.equal(hiddenPid.isError, false, hiddenPid.content[0]?.text);
                assert.equal(hiddenPid.content[0]?.text.trim(), "isolated");

                const strictWorkspacePolicy: SandboxPolicy = {
                    ...policy,
                    writableRoots: [canonicalizeSandboxPath(workspaceDir) ?? workspaceDir],
                };
                const blockedWrite = await runShell(
                    `touch "${join(outsideDir, "escape.txt")}"`,
                    null,
                    { cwd: workspaceDir, sandbox: { manager, policy: strictWorkspacePolicy } },
                );
                assert.equal(blockedWrite.isError, true);

                const maskedSecret = await runShell(`cat "${join(fakeHome, "taco.json")}"`, null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy },
                });
                assert.ok(!maskedSecret.content[0]?.text.includes("sk-secret"));

                const readOnlyPolicy = resolveWorkspaceSandboxPolicy({
                    cwd: workspaceDir,
                    executionCwd: workspaceDir,
                    home: fakeHome,
                    forceReadOnly: true,
                    readConfig: () => ({ sandbox: { enabled: true } }),
                });
                const readOk = await runShell("cat inside.txt", null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy: readOnlyPolicy },
                });
                assert.equal(readOk.isError, false, readOk.content[0]?.text);
                assert.equal(readOk.content[0]?.text.trim(), "ok");

                const blockedRo = await runShell("echo nope > ro.txt", null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy: readOnlyPolicy },
                });
                assert.equal(blockedRo.isError, true);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
}
