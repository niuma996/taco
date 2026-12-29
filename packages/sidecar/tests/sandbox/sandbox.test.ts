import { strict as assert } from "node:assert";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { asSessionId } from "@taco-ai/protocol";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import type { SessionTaskState } from "../../src/runtime/session/sessionTaskState.ts";
import { prepareChildAttach } from "../../src/runtime/subagent/childAttach.ts";
import {
    canonicalizeSandboxPath,
    resolveHostBuildHookDenyPaths,
    resolveHostSensitiveDirs,
    resolveLinkedWorktreeGitDirs,
    resolveLinuxEnsureCacheDirs,
    resolveTacoDeniedPaths,
    resolveTacoHomeReadOnlyDirs,
    resolveToolchainCacheRoots,
} from "../../src/sandbox/paths.ts";
import {
    createWorkspaceSandboxResolvers,
    resolveWorkspaceSandboxPolicy,
} from "../../src/sandbox/policyResolver.ts";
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
import {
    buildWindowsSandboxArgs,
    createWindowsRestrictedStrategy,
    resolveWindowsSandboxBinary,
} from "../../src/sandbox/strategies/windowsRestricted.ts";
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
                ? createWindowsRestrictedStrategy()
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

    it("blocks writes to denyWriteDirs while preserving reads unless also in denyReadDirs", () => {
        const profile = buildSeatbeltProfile(
            makePolicy({
                writableRoots: ["/home/user"],
                denyWriteDirs: ["/home/user/.ssh"],
                denyReadDirs: ["/home/user/.taco/channels"],
            }),
        );
        const allowWriteIdx = profile.indexOf('(subpath "/home/user")');
        const denyWriteIdx = profile.indexOf('(deny file-write*\n    (subpath "/home/user/.ssh")');
        assert.ok(allowWriteIdx > 0);
        assert.ok(denyWriteIdx > allowWriteIdx);
        assert.ok(
            !profile.includes('(deny file-read-data file-write*\n    (subpath "/home/user/.ssh")'),
        );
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

    it("remounts denyWriteDirs read-only after writable binds on Linux", () => {
        const args = buildBwrapArgs(
            makeSpec({ cwd: "/home/user/project" }),
            makePolicy({
                writableRoots: ["/home/user"],
                denyWriteDirs: ["/home/user/.ssh"],
                denyReadDirs: ["/home/user/.taco/channels"],
            }),
            () => true,
        );
        const homeIdx = args.indexOf("/home/user");
        const sshIdx = args.indexOf("/home/user/.ssh");
        assert.ok(homeIdx > 0);
        assert.ok(sshIdx > homeIdx);
        assert.equal(args[sshIdx - 1], "--ro-bind");
    });

    it("materializes missing ensureWritableDirs and sensitive dirs under writable roots on Linux", async () => {
        const ensured: string[] = [];
        const existing = new Set<string>(["/home/user"]);
        const strategy = createLinuxBwrapStrategy({
            resolveBinary: () => "/usr/bin/bwrap",
            pathExists: (p) => existing.has(p),
            ensureDir: (p) => {
                ensured.push(p);
                existing.add(p);
            },
        });
        const wrapped = await strategy.wrap(
            makeSpec({ cwd: "/home/user" }),
            makePolicy({
                writableRoots: ["/home/user"],
                ensureWritableDirs: ["/home/user/.cache"],
                readOnlyDirs: ["/home/user/.taco"],
                denyWriteDirs: ["/home/user/.ssh"],
                denyReadDirs: ["/home/user/.taco/channels"],
            }),
        );
        assert.equal(wrapped.applied, true);
        assert.deepEqual(ensured, ["/home/user/.cache", "/home/user/.ssh"]);
        const args = wrapped.spec.args ?? [];
        const sshIdx = args.indexOf("/home/user/.ssh");
        assert.ok(sshIdx > 0);
        assert.equal(args[sshIdx - 1], "--ro-bind");

        const outsideEnsured: string[] = [];
        const scopedStrategy = createLinuxBwrapStrategy({
            resolveBinary: () => "/usr/bin/bwrap",
            pathExists: (p) => p === "/workspace",
            ensureDir: (p) => {
                outsideEnsured.push(p);
            },
        });
        await scopedStrategy.wrap(
            makeSpec({ cwd: "/workspace" }),
            makePolicy({
                writableRoots: ["/workspace"],
                denyWriteDirs: ["/home/user/.ssh"],
                denyReadDirs: ["/home/user/.taco/channels"],
            }),
        );
        assert.deepEqual(outsideEnsured, []);
    });

    it("expands multi-language toolchain caches without exposing bin/config dirs", () => {
        const darwinCaches = resolveToolchainCacheRoots("/home/u", "darwin");
        const linuxCaches = resolveToolchainCacheRoots("/home/u", "linux");
        for (const rel of [
            ".cache",
            ".npm",
            ".bun/install/cache",
            ".yarn/berry/cache",
            "go/pkg",
            ".cargo/registry",
            ".cargo/git",
            ".m2/repository",
            ".gradle/caches",
            ".gradle/wrapper",
            ".gradle/daemon",
            ".ivy2/cache",
            ".sbt/boot",
            ".nuget/packages",
            ".bundle/cache",
            ".composer/cache",
            ".conda/pkgs",
        ]) {
            assert.ok(darwinCaches.includes(join("/home/u", rel)), `darwin missing ${rel}`);
            assert.ok(linuxCaches.includes(join("/home/u", rel)), `linux missing ${rel}`);
        }
        assert.ok(darwinCaches.includes("/home/u/.matplotlib"));
        assert.ok(linuxCaches.includes("/home/u/.local/share/pnpm"));
        for (const forbidden of [
            "go/bin",
            ".cargo/bin",
            ".cargo/config.toml",
            ".gradle/init.d",
            ".bun/bin",
            ".dotnet/tools",
            ".config",
            ".ssh",
        ]) {
            assert.ok(
                !darwinCaches.some((p) => p.endsWith(forbidden)),
                `darwin should exclude ${forbidden}`,
            );
            assert.ok(
                !linuxCaches.some((p) => p.endsWith(forbidden)),
                `linux should exclude ${forbidden}`,
            );
        }

        const ensured = resolveLinuxEnsureCacheDirs(
            "/home/u",
            (p) => p === "/home/u/.cargo",
            (bin) => bin === "go",
        );
        assert.ok(ensured.includes("/home/u/.cache"));
        assert.ok(ensured.includes("/home/u/.cargo/registry"));
        assert.ok(ensured.includes("/home/u/.cargo/git"));
        assert.ok(ensured.includes("/home/u/go/pkg"));
        assert.ok(!ensured.includes("/home/u/.m2/repository"));
        assert.ok(!ensured.includes("/home/u/.nuget/packages"));
    });

    it("blocks requireSandbox before permissionBroker evaluation and ignores stdout EPERM for bypass", async () => {
        if (process.platform === "win32") return;
        let evalCalls = 0;
        const broker = new PermissionBroker(() => ({ mode: "full", allow: [], deny: [] }));
        const origEval = broker.evaluateAndRequest.bind(broker);
        broker.evaluateAndRequest = async (args) => {
            evalCalls++;
            return origEval(args);
        };
        const unavailableManager = new SandboxManager(process.platform, {
            [process.platform]: createNoopStrategy("bwrap_not_found"),
        });
        const requiredTool = createShellTool({
            permissionBroker: broker,
            sessionId: "sb-req",
            resolveSandbox: (ctx) => ({
                manager: unavailableManager,
                policy: makePolicy({ cwd: ctx.env.cwd, requireSandbox: true }),
            }),
        });
        const env = new NodeExecutionEnv({ cwd: tmpdir() });
        const blocked = await invokeTool(requiredTool, { command: "echo hi" }, { env });
        assert.equal(blocked.isError, true);
        assert.equal((blocked.details as { sandboxBlocked?: boolean }).sandboxBlocked, true);
        assert.equal(evalCalls, 0);

        // stdout containing EPERM must NOT trigger a sandboxBypass approval prompt.
        let bypassRequests = 0;
        const stdoutEpermStrategy: SandboxStrategy = {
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
                        args: ["-c", "echo 'handles EPERM correctly'; exit 1"],
                        cwd: spec.cwd,
                        env: spec.env,
                    },
                };
            },
        };
        const stdoutManager = new SandboxManager(process.platform, {
            [process.platform]: stdoutEpermStrategy,
        });
        const bypassBroker = new PermissionBroker(() => ({ mode: "full", allow: [], deny: [] }));
        bypassBroker.on("requested", (req: { kind: string }) => {
            if (req.kind === "sandboxBypass") bypassRequests++;
        });
        const tool = createShellTool({
            permissionBroker: bypassBroker,
            sessionId: "sb-stdout",
            resolveSandbox: (ctx) => ({
                manager: stdoutManager,
                policy: makePolicy({ cwd: ctx.env.cwd }),
            }),
        });
        const res = await invokeTool(tool, { command: "pnpm test" }, { env });
        assert.equal(res.isError, true);
        assert.equal((res.details as { sandboxDenied?: boolean }).sandboxDenied, undefined);
        assert.equal(bypassRequests, 0);
    });

    it("passes resolveReadOnlySandbox through prepareChildAttach so IM/unattended policies apply", async () => {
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
        const spyManager = new SandboxManager(process.platform, {
            [process.platform]: spyStrategy,
        });
        const dummyShell = createShellTool();
        const prepared = await prepareChildAttach(
            {
                toolsForChildSession: async () => ({
                    tools: [dummyShell],
                    taskState: {
                        taskStore: { currentListId: null, lists: new Map() },
                        planState: { active: false, currentSlug: null },
                        tasksDir: tmpdir(),
                    },
                }),
                systemPromptContributors: [],
                projectContext: "",
                hideWorkspacePath: true,
                getParentInstructionsBlock: () => "",
                resolveReadOnlySandbox: (ctx) => ({
                    manager: spyManager,
                    policy: resolveWorkspaceSandboxPolicy({
                        cwd: ctx.env.cwd,
                        isIm: true,
                        isUnattendedTurn: () => true,
                        imSandboxPolicy: { network: "deny", requireSandbox: true },
                        forceReadOnly: true,
                        userHome: "/home/tester",
                        readConfig: () => ({ sandbox: { enabled: true } }),
                    }),
                }),
            },
            {
                sessionId: asSessionId("child-im"),
                agentType: "explorer",
                childDepth: 1,
                allowedTools: [dummyShell],
                modelIdentity: undefined,
            },
        );
        const childShell = prepared.tools.find((t) => t.name === "shell");
        assert.ok(childShell);
        await invokeTool(
            childShell,
            { command: "pwd" },
            { env: new NodeExecutionEnv({ cwd: tmpdir() }) },
        );
        assert.equal(seen.length, 1);
        assert.equal(seen[0]?.readOnly, true);
        assert.equal(seen[0]?.network, "deny");
        assert.equal(seen[0]?.requireSandbox, true);
        assert.ok(seen[0]?.denyReadDirs.some((d) => d.endsWith(".ssh")));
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
            for (const roDir of resolveTacoHomeReadOnlyDirs(fakeHome)) {
                assert.ok(
                    localMain.readOnlyDirs?.includes(roDir),
                    `expected ${roDir} in readOnlyDirs`,
                );
            }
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

            const sshDir = resolveHostSensitiveDirs(fakeUserHome).find((p) => p.endsWith(".ssh"));
            assert.ok(sshDir);
            assert.ok(localMain.denyWriteDirs?.includes(sshDir));
            assert.ok(!localMain.denyReadDirs.includes(sshDir));

            const unattended = resolveWorkspaceSandboxPolicy({
                cwd: ws,
                home: fakeHome,
                userHome: fakeUserHome,
                isUnattendedTurn: () => true,
                imSandboxPolicy: { network: "deny", requireSandbox: true },
                readConfig: () => ({ sandbox: { network: "allow", allowToolchainCaches: false } }),
            });
            assert.equal(unattended.network, "deny");
            assert.equal(unattended.requireSandbox, true);
            assert.ok(unattended.denyReadDirs.includes(sshDir));
            assert.ok(
                !unattended.writableRoots.includes(
                    canonicalizeSandboxPath(join(fakeUserHome, ".npm")) ?? "",
                ),
            );
            assert.ok(imPolicy.denyReadDirs.includes(sshDir));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("SandboxManager and runShell integration", () => {
    it("reports Windows restricted states honestly, enforces basic fail-closed, checks win32 caches/errors, and retries failed probes after TTL", async () => {
        const missingHelper = new SandboxManager("win32", {
            win32: createWindowsRestrictedStrategy({ resolveBinary: () => undefined }),
        });
        assert.deepEqual(await missingHelper.getStatus(), {
            backend: "windows-restricted",
            available: false,
            reason: "windows_helper_missing",
        });
        assert.equal((await missingHelper.wrap(makeSpec(), makePolicy())).applied, false);

        // Source-mode fallback must resolve to <repo>/crates/..., not packages/crates/...
        const seenCandidates: string[] = [];
        const expectedDevBin = join(
            import.meta.dirname,
            "..",
            "..",
            "..",
            "..",
            "crates",
            "taco-win-sandbox",
            "target",
            "release",
            "taco-win-sandbox.exe",
        );
        const foundDevBin = resolveWindowsSandboxBinary({
            env: {},
            resourcesDir: "/fake/packages/sidecar/src",
            pathExists: (p) => {
                seenCandidates.push(p);
                return p === expectedDevBin;
            },
        });
        assert.equal(foundDevBin, expectedDevBin);
        assert.ok(seenCandidates.every((p) => !p.includes("packages/crates")));

        const failedDirect = createWindowsRestrictedStrategy({
            resolveBinary: () => "C:\\taco\\taco-win-sandbox.exe",
            runProbe: async () => ({ ok: false, detail: "win32 err 5" }),
        });
        assert.equal(
            (await failedDirect.wrap(makeSpec({ args: ["cmd"] }), makePolicy())).applied,
            false,
        );

        const failedHelper = new SandboxManager("win32", {
            win32: createWindowsRestrictedStrategy({
                resolveBinary: () => "C:\\taco\\taco-win-sandbox.exe",
                runProbe: async () => ({ ok: false, detail: "win32 err 5" }),
            }),
        });
        assert.deepEqual(await failedHelper.getStatus(), {
            backend: "windows-restricted",
            available: false,
            reason: "windows_sandbox_failed",
            detail: "win32 err 5",
        });

        const basicDirect = createWindowsRestrictedStrategy({
            resolveBinary: () => "C:\\taco\\taco-win-sandbox.exe",
            runProbe: async () => ({ ok: true, isolationLevel: "basic" }),
        });
        // Unprobed wrap() auto-probes and returns isolationLevel.
        const autoWrapped = await basicDirect.wrap(
            makeSpec({ command: "powershell.exe", args: ["-Command", "pwd"] }),
            makePolicy(),
        );
        assert.equal(autoWrapped.applied, true);
        assert.equal(autoWrapped.isolationLevel, "basic");

        assert.throws(
            () => buildWindowsSandboxArgs(makeSpec({ args: null }), makePolicy()),
            /explicit argv/,
        );

        const basicHelper = new SandboxManager("win32", {
            win32: createWindowsRestrictedStrategy({
                resolveBinary: () => "C:\\taco\\taco-win-sandbox.exe",
                runProbe: async () => ({ ok: true, isolationLevel: "basic" }),
            }),
        });
        assert.deepEqual(await basicHelper.getStatus(), {
            backend: "windows-restricted",
            available: true,
            isolationLevel: "basic",
        });
        assert.deepEqual(
            buildWindowsSandboxArgs(
                makeSpec({ command: "powershell.exe", args: ["-NoProfile", "-Command", "pwd"] }),
                makePolicy({ readOnly: true }),
            ),
            ["--read-only", "--", "powershell.exe", "-NoProfile", "-Command", "pwd"],
        );
        assert.deepEqual(
            buildWindowsSandboxArgs(
                makeSpec({ command: "powershell.exe", args: ["-Command", "pwd"] }),
                makePolicy({ readOnly: false }),
            ),
            ["--", "powershell.exe", "-Command", "pwd"],
        );
        const basicRequired = await basicHelper.checkRequiredSandbox(
            makePolicy({ requireSandbox: true }),
        );
        assert.ok(basicRequired?.blockReason.includes("basic isolation"));

        const winCaches = resolveToolchainCacheRoots("C:\\Users\\alice", "win32", {
            LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
            APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        });
        assert.ok(winCaches.some((p) => p.includes("npm-cache")));
        assert.ok(winCaches.some((p) => p.includes("pnpm") && p.includes("store")));
        assert.ok(winCaches.some((p) => p.includes("pip") && p.includes("Cache")));
        assert.ok(winCaches.some((p) => p.includes("uv") && p.includes("cache")));
        assert.ok(winCaches.some((p) => p.includes("go-build")));
        assert.ok(!winCaches.some((p) => p.endsWith("AppData\\Roaming\\npm")));
        assert.ok(!winCaches.some((p) => p.endsWith(".cargo/bin") || p.endsWith(".cargo\\bin")));

        const safeFallbackCaches = resolveToolchainCacheRoots("C:\\Users\\alice", "win32", {
            LOCALAPPDATA: "C:\\bad\npath",
            APPDATA: "C:\\bad\0path",
        });
        assert.ok(safeFallbackCaches.every((p) => !p.includes("bad")));

        const noopWin = new SandboxManager("win32", {
            win32: createNoopStrategy("windows_unsupported"),
        });
        assert.deepEqual(await noopWin.getStatus(), {
            backend: "none",
            available: false,
            reason: "windows_unsupported",
        });

        if (process.platform !== "win32") {
            const makeWinErrManager = (stderrLine: string) =>
                new SandboxManager(process.platform, {
                    [process.platform]: {
                        id: "windows-restricted",
                        async probe() {
                            return {
                                backend: "windows-restricted",
                                available: true,
                                isolationLevel: "basic",
                            };
                        },
                        async wrap(spec: SpawnSpec) {
                            return {
                                applied: true,
                                backend: "windows-restricted",
                                isolationLevel: "basic",
                                spec: {
                                    command: "/bin/sh",
                                    args: ["-c", `echo '${stderrLine}' >&2; exit 1`],
                                    cwd: spec.cwd,
                                    env: spec.env,
                                },
                            };
                        },
                    },
                });
            // Non-readOnly basic mode must ignore generic Access is denied.
            const nonRoDenied = await runShell("echo blocked", null, {
                cwd: tmpdir(),
                sandbox: {
                    manager: makeWinErrManager("Access is denied"),
                    policy: makePolicy({ readOnly: false }),
                },
            });
            assert.equal(nonRoDenied.details.sandboxDenied, undefined);

            // readOnly basic mode treats Access is denied as Low-IL denial with truthful wording.
            const roDenied = await runShell("echo blocked", null, {
                cwd: tmpdir(),
                sandbox: {
                    manager: makeWinErrManager("Access is denied"),
                    policy: makePolicy({ readOnly: true }),
                },
            });
            assert.equal(roDenied.details.sandboxDenied, true);
            assert.match(roDenied.content[0]?.text ?? "", /Low Integrity mode/);

            // Helper-prefixed errors always report sandboxDenied with restricted-mode wording.
            const wrapperDenied = await runShell("echo blocked", null, {
                cwd: tmpdir(),
                sandbox: {
                    manager: makeWinErrManager("taco-win-sandbox: CreateProcessAsUserW failed"),
                    policy: makePolicy({ readOnly: false }),
                },
            });
            assert.equal(wrapperDenied.details.sandboxDenied, true);
            assert.match(wrapperDenied.content[0]?.text ?? "", /restricted token and Job Object/);
            assert.ok(!(wrapperDenied.content[0]?.text ?? "").includes("credential paths"));
        }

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

    it("fails closed when requireSandbox is true and sandbox is disabled or unavailable", async () => {
        const disabledManager = new SandboxManager(process.platform, {
            [process.platform]: createNoopStrategy("bwrap_not_found"),
        });
        const blockedWhenDisabled = await disabledManager.wrap(
            makeSpec(),
            makePolicy({ enabled: false, requireSandbox: true }),
        );
        assert.equal(blockedWhenDisabled.blocked, true);
        assert.equal(blockedWhenDisabled.applied, false);

        const blockedResult = await runShell("echo should-not-run", null, {
            cwd: tmpdir(),
            sandbox: {
                manager: disabledManager,
                policy: makePolicy({ enabled: true, requireSandbox: true }),
            },
        });
        assert.equal(blockedResult.isError, true);
        assert.equal(blockedResult.details.sandboxBlocked, true);
        assert.match(blockedResult.content[0]?.text ?? "", /required by channel policy/);
    });

    it("supports one-time sandboxBypass retry on denial and refuses in IM or on user denial", async () => {
        if (process.platform === "win32") return;
        let wrapCount = 0;
        const fakeSandbox: SandboxStrategy = {
            id: "seatbelt",
            async probe() {
                return { backend: "seatbelt", available: true };
            },
            async wrap(spec) {
                wrapCount++;
                return {
                    applied: true,
                    backend: "seatbelt",
                    spec: {
                        command: "/bin/sh",
                        args: ["-c", "echo 'Operation not permitted' >&2; exit 1"],
                        cwd: spec.cwd,
                        env: spec.env,
                    },
                };
            },
        };
        const manager = new SandboxManager(process.platform, { [process.platform]: fakeSandbox });
        const broker = new PermissionBroker(() => ({ mode: "full", allow: [], deny: [] }));
        broker.on("requested", (req: { requestId: string; kind: string }) => {
            if (req.kind === "sandboxBypass") {
                broker.resolve(req.requestId, true, "once");
            }
        });
        const tool = createShellTool({
            permissionBroker: broker,
            sessionId: "sb-bypass",
            resolveSandbox: (ctx) => ({ manager, policy: makePolicy({ cwd: ctx.env.cwd }) }),
        });
        const env = new NodeExecutionEnv({ cwd: tmpdir() });
        const textOf = (content: ReadonlyArray<{ type: string; text?: string }>) =>
            content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
        const retried = await invokeTool(tool, { command: "echo retried-ok" }, { env });
        const retriedDetails = retried.details as
            | { sandboxed?: boolean; sandboxBypassed?: boolean }
            | undefined;
        assert.equal(retried.isError, false);
        assert.equal(retriedDetails?.sandboxBypassed, true);
        assert.equal(retriedDetails?.sandboxed, false);
        assert.match(textOf(retried.content), /retried-ok/);
        assert.equal(wrapCount, 1);

        const denyBroker = new PermissionBroker(() => ({ mode: "full", allow: [], deny: [] }));
        denyBroker.on("requested", (req: { requestId: string; kind: string }) => {
            if (req.kind === "sandboxBypass") {
                denyBroker.resolve(req.requestId, false, "once");
            }
        });
        const denyTool = createShellTool({
            permissionBroker: denyBroker,
            sessionId: "sb-deny",
            resolveSandbox: (ctx) => ({ manager, policy: makePolicy({ cwd: ctx.env.cwd }) }),
        });
        const denied = await invokeTool(denyTool, { command: "echo nope" }, { env });
        assert.equal(denied.isError, true);
        assert.match(textOf(denied.content), /denied by the user/);
        assert.equal(wrapCount, 2);

        const imBroker = new PermissionBroker(() => ({ mode: "full", allow: [], deny: [] }), {
            refuseApprovals: true,
        });
        const imTool = createShellTool({
            permissionBroker: imBroker,
            sessionId: "sb-im",
            resolveSandbox: (ctx) => ({ manager, policy: makePolicy({ cwd: ctx.env.cwd }) }),
        });
        const imResult = await invokeTool(imTool, { command: "echo im" }, { env });
        assert.equal(imResult.isError, true);
        assert.ok(!textOf(imResult.content).includes("denied by the user"));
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
                    resolveReadOnlySandbox: (ctx) => ({
                        manager: defaultSandboxManager,
                        policy: resolveWorkspaceSandboxPolicy({
                            cwd: ctx.env.cwd,
                            forceReadOnly: true,
                            readConfig: () => ({ sandbox: { enabled: true } }),
                        }),
                    }),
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

                // Tiered host credential dir: write-blocked even under writableRoot, read-allowed when interactive.
                const fakeUserHome = join(root, "user-home");
                const fakeSsh = join(fakeUserHome, ".ssh");
                mkdirSync(fakeSsh, { recursive: true });
                writeFileSync(join(fakeSsh, "known_hosts"), "example.com\n");
                const interactivePolicy = resolveWorkspaceSandboxPolicy({
                    cwd: fakeUserHome,
                    executionCwd: fakeUserHome,
                    home: fakeHome,
                    userHome: fakeUserHome,
                    readConfig: () => ({ sandbox: { enabled: true } }),
                });
                const sshReadOk = await runShell(`cat "${join(fakeSsh, "known_hosts")}"`, null, {
                    cwd: fakeUserHome,
                    sandbox: { manager, policy: interactivePolicy },
                });
                assert.equal(sshReadOk.isError, false, sshReadOk.content[0]?.text);
                assert.equal(sshReadOk.content[0]?.text.trim(), "example.com");

                const sshWriteBlocked = await runShell(
                    `echo bad >> "${join(fakeSsh, "known_hosts")}"`,
                    null,
                    { cwd: fakeUserHome, sandbox: { manager, policy: interactivePolicy } },
                );
                assert.equal(sshWriteBlocked.isError, true);

                // Outbound network blocking allows basic shell commands and refuses TCP connect.
                const netDenyPolicy = resolveWorkspaceSandboxPolicy({
                    cwd: workspaceDir,
                    executionCwd: workspaceDir,
                    home: fakeHome,
                    readConfig: () => ({ sandbox: { enabled: true, network: "deny" } }),
                });
                const basicOk = await runShell("echo net-ok", null, {
                    cwd: workspaceDir,
                    sandbox: { manager, policy: netDenyPolicy },
                });
                assert.equal(basicOk.isError, false, basicOk.content[0]?.text);
                const connectBlocked = await runShell(
                    `node -e "const net=require('net');const s=net.connect(80,'1.1.1.1');s.on('error',e=>{console.error(e.code||e.message);process.exit(1)});s.setTimeout(1500,()=>process.exit(2))"`,
                    null,
                    { cwd: workspaceDir, sandbox: { manager, policy: netDenyPolicy } },
                );
                assert.equal(connectBlocked.isError, true);
                assert.equal(connectBlocked.details.sandboxed, true);
                assert.equal(connectBlocked.details.sandboxBackend, "seatbelt");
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

        it("blocks creating nonexistent config.worktree, hooks, and host dotfiles under writable roots", async () => {
            const root = mkdtempSync(join(tmpdir(), "taco-bwrap-missing-"));
            const userHome = join(root, "home");
            const projectRoot = join(userHome, "repo");
            const commonDir = join(projectRoot, ".git");
            const gitDir = join(commonDir, "worktrees", "feat");
            const worktreeDir = join(projectRoot, ".taco", "worktrees", "feat");
            mkdirSync(join(commonDir, "objects"), { recursive: true });
            mkdirSync(join(commonDir, "refs"), { recursive: true });
            mkdirSync(gitDir, { recursive: true });
            mkdirSync(worktreeDir, { recursive: true });
            writeFileSync(join(commonDir, "HEAD"), "ref: refs/heads/main\n");
            writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feat\n");
            writeFileSync(join(gitDir, "commondir"), "../..\n");
            writeFileSync(join(gitDir, "gitdir"), `${join(worktreeDir, ".git")}\n`);
            writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`);

            const manager = new SandboxManager("linux", {
                linux: createLinuxBwrapStrategy(),
            });
            try {
                const policy = resolveWorkspaceSandboxPolicy({
                    cwd: worktreeDir,
                    home: join(root, "taco"),
                    userHome,
                    readConfig: () => ({
                        sandbox: { enabled: true },
                        commandPermissions: { mode: "ask", allowedDirectories: [userHome] },
                    }),
                });
                const missingTargets = [
                    join(gitDir, "config.worktree"),
                    join(gitDir, "hooks", "pre-commit"),
                    join(userHome, ".config", "evil"),
                    join(userHome, ".local", "bin", "evil"),
                    join(userHome, ".bashrc"),
                ];
                for (const target of missingTargets) {
                    const res = await runShell(`touch "${target}"`, null, {
                        cwd: worktreeDir,
                        sandbox: { manager, policy },
                    });
                    assert.equal(res.isError, true, `expected write to ${target} to be blocked`);
                    assert.equal(existsSync(target), false, `expected ${target} not to exist`);
                }
                assert.equal(existsSync(join(gitDir, "config.worktree")), false);
                assert.equal(existsSync(join(gitDir, "hooks")), false);
                assert.equal(existsSync(join(userHome, ".config")), false);
                assert.equal(existsSync(join(userHome, ".local", "bin")), false);
                assert.equal(existsSync(join(userHome, ".bashrc")), false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
}

describe("P0 sandbox boundary regressions", () => {
    it("locks readOnlyDirs on macOS Seatbelt and re-allows explicit writable descendants", () => {
        const profile = buildSeatbeltProfile(
            makePolicy({
                writableRoots: ["/Users/alice", "/Users/alice/.taco/skills"],
                readOnlyDirs: ["/Users/alice/.taco", "/Users/alice/.config"],
                denyWriteFiles: ["/Users/alice/.cargo/config.toml"],
            }),
        );
        const allowHomeIdx = profile.indexOf('(subpath "/Users/alice")');
        const denyTacoIdx = profile.indexOf(
            '(deny file-write*\n    (subpath "/Users/alice/.taco")',
        );
        const reallowSkillsIdx = profile.lastIndexOf('(subpath "/Users/alice/.taco/skills")');
        const denyCargoIdx = profile.indexOf(
            '(deny file-write*\n    (literal "/Users/alice/.cargo/config.toml"))',
        );
        assert.ok(allowHomeIdx > 0);
        assert.ok(denyTacoIdx > allowHomeIdx, "readOnlyDirs must be denied after writableRoots");
        assert.ok(reallowSkillsIdx > denyTacoIdx, "writable descendants must be re-allowed");
        assert.ok(denyCargoIdx > reallowSkillsIdx, "denyWriteFiles must stay denied");
    });

    it("protects host build-hook paths when $HOME is writable without locking explicit workspaces inside them", () => {
        const root = mkdtempSync(join(tmpdir(), "taco-hook-deny-"));
        const userHome = join(root, "home");
        const tacoDir = join(userHome, ".taco");
        const nvimDir = join(userHome, ".config", "nvim");
        mkdirSync(nvimDir, { recursive: true });
        mkdirSync(tacoDir, { recursive: true });
        try {
            const homePolicy = resolveWorkspaceSandboxPolicy({
                cwd: userHome,
                home: tacoDir,
                userHome,
                readConfig: () => ({ sandbox: { enabled: true } }),
            });
            const hooks = resolveHostBuildHookDenyPaths(userHome);
            const canonicalTaco = canonicalizeSandboxPath(tacoDir) ?? tacoDir;
            assert.ok(homePolicy.readOnlyDirs?.includes(canonicalTaco));
            for (const dir of hooks.dirs) {
                assert.ok(
                    homePolicy.readOnlyDirs?.includes(dir),
                    `expected ${dir} in readOnlyDirs when $HOME is writable`,
                );
            }
            for (const file of hooks.files) {
                assert.ok(
                    homePolicy.denyWriteFiles?.includes(file),
                    `expected ${file} in denyWriteFiles when $HOME is writable`,
                );
            }

            const nvimPolicy = resolveWorkspaceSandboxPolicy({
                cwd: nvimDir,
                home: tacoDir,
                userHome,
                readConfig: () => ({
                    sandbox: { enabled: true },
                    commandPermissions: { mode: "ask", allowedDirectories: [userHome] },
                }),
            });
            const canonicalConfig =
                canonicalizeSandboxPath(join(userHome, ".config")) ?? join(userHome, ".config");
            assert.ok(
                !nvimPolicy.readOnlyDirs?.includes(canonicalConfig),
                "explicit workspace under ~/.config must remain writable",
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("binds existing denyWriteFiles onto themselves on Linux bwrap (never /dev/null)", () => {
        const cargoCfg = "/home/user/.cargo/config.toml";
        const args = buildBwrapArgs(
            makeSpec({ cwd: "/home/user" }),
            makePolicy({
                writableRoots: ["/home/user"],
                denyWriteFiles: [cargoCfg],
            }),
            (p) => p === "/home/user" || p === cargoCfg,
        );
        const idx = args.indexOf(cargoCfg);
        assert.ok(idx >= 1);
        assert.equal(args[idx - 1], "--ro-bind");
        assert.equal(args[idx + 1], cargoCfg);
        assert.notEqual(args[idx - 1] === "--ro-bind" ? args[idx] : "", "/dev/null");
    });

    it("adds only narrow verified linked worktree subpaths while protecting config, pointers, and hooks", () => {
        const root = mkdtempSync(join(tmpdir(), "taco-wt-sandbox-"));
        const projectRoot = join(root, "repo");
        const commonDir = join(projectRoot, ".git");
        const gitDir = join(commonDir, "worktrees", "feature");
        const worktreeDir = join(projectRoot, ".taco", "worktrees", "feature");
        const commonHooks = join(commonDir, "hooks");
        const wtHooks = join(gitDir, "hooks");
        const objectsDir = join(commonDir, "objects");
        const refsDir = join(commonDir, "refs");
        const logsDir = join(commonDir, "logs");
        mkdirSync(commonHooks, { recursive: true });
        mkdirSync(wtHooks, { recursive: true });
        mkdirSync(objectsDir, { recursive: true });
        mkdirSync(refsDir, { recursive: true });
        mkdirSync(logsDir, { recursive: true });
        mkdirSync(worktreeDir, { recursive: true });
        writeFileSync(join(commonDir, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(commonDir, "config"), "[core]\n");
        writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feature\n");
        writeFileSync(join(gitDir, "commondir"), "../..\n");
        writeFileSync(join(gitDir, "gitdir"), `${join(worktreeDir, ".git")}\n`);
        writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`);
        try {
            const linked = resolveLinkedWorktreeGitDirs(worktreeDir);
            assert.ok(linked);
            const canonicalGitDir = canonicalizeSandboxPath(gitDir) ?? gitDir;
            const canonicalCommonDir = canonicalizeSandboxPath(commonDir) ?? commonDir;
            const canonicalObjects = canonicalizeSandboxPath(objectsDir) ?? objectsDir;
            const canonicalRefs = canonicalizeSandboxPath(refsDir) ?? refsDir;
            const canonicalLogs = canonicalizeSandboxPath(logsDir) ?? logsDir;
            const canonicalProject = canonicalizeSandboxPath(projectRoot) ?? projectRoot;
            assert.deepEqual(linked.writableDirs, [
                canonicalGitDir,
                canonicalObjects,
                canonicalRefs,
                canonicalLogs,
            ]);
            assert.ok(
                linked.readOnlyDirs.includes(canonicalizeSandboxPath(commonHooks) ?? commonHooks),
            );
            assert.ok(linked.readOnlyDirs.includes(canonicalizeSandboxPath(wtHooks) ?? wtHooks));

            const policy = resolveWorkspaceSandboxPolicy({
                cwd: worktreeDir,
                home: join(root, "taco"),
                userHome: join(root, "home"),
                readConfig: () => ({ sandbox: { enabled: true } }),
            });
            assert.ok(policy.writableRoots.includes(canonicalGitDir));
            assert.ok(policy.writableRoots.includes(canonicalObjects));
            assert.ok(policy.writableRoots.includes(canonicalRefs));
            assert.ok(policy.writableRoots.includes(canonicalLogs));
            assert.ok(
                !policy.writableRoots.includes(canonicalCommonDir),
                "must not open the whole shared .git directory",
            );
            assert.ok(
                !policy.writableRoots.includes(canonicalProject),
                "must not open the whole parent checkout",
            );
            assert.ok(
                policy.readOnlyDirs?.includes(canonicalizeSandboxPath(commonHooks) ?? commonHooks),
            );
            assert.ok(policy.readOnlyDirs?.includes(canonicalizeSandboxPath(wtHooks) ?? wtHooks));
            for (const protectedFile of [
                join(commonDir, "config"),
                join(gitDir, "config.worktree"),
                join(gitDir, "commondir"),
                join(gitDir, "gitdir"),
            ]) {
                const canonicalFile = canonicalizeSandboxPath(protectedFile) ?? protectedFile;
                assert.ok(
                    policy.denyWriteFiles?.includes(canonicalFile),
                    `expected ${canonicalFile} in denyWriteFiles`,
                );
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("rejects forged, mismatched, escaping, or symlinked .git files", () => {
        const root = mkdtempSync(join(tmpdir(), "taco-wt-evil-"));
        try {
            // 1. `gitdir: /` must never add `/` to writableRoots.
            const rootWs = join(root, "root-escape");
            mkdirSync(rootWs, { recursive: true });
            writeFileSync(join(rootWs, ".git"), "gitdir: /\n");
            assert.equal(resolveLinkedWorktreeGitDirs(rootWs), undefined);
            const rootPolicy = resolveWorkspaceSandboxPolicy({
                cwd: rootWs,
                home: join(root, "taco"),
                userHome: join(root, "home"),
                readConfig: () => ({ sandbox: { enabled: true } }),
            });
            assert.ok(!rootPolicy.writableRoots.includes("/"));

            // 2. Fake worktrees/<leaf> whose commondir traverses outside its parent.
            const traversalWs = join(root, "traversal");
            const fakeGitDir = join(traversalWs, "fake", "worktrees", "x");
            mkdirSync(fakeGitDir, { recursive: true });
            writeFileSync(join(fakeGitDir, "HEAD"), "ref: refs/heads/x\n");
            writeFileSync(join(fakeGitDir, "gitdir"), `${join(traversalWs, ".git")}\n`);
            writeFileSync(join(fakeGitDir, "commondir"), "../../..\n");
            writeFileSync(join(traversalWs, ".git"), `gitdir: ${fakeGitDir}\n`);
            assert.equal(resolveLinkedWorktreeGitDirs(traversalWs), undefined);

            // 3. Unrelated valid repo's gitDir whose back-pointer points elsewhere.
            const otherRepo = join(root, "other");
            const otherCommon = join(otherRepo, ".git");
            const otherGitDir = join(otherCommon, "worktrees", "leaf");
            const otherWt = join(otherRepo, "wt");
            const attackerWs = join(root, "attacker");
            mkdirSync(join(otherCommon, "objects"), { recursive: true });
            mkdirSync(join(otherCommon, "refs"), { recursive: true });
            mkdirSync(otherGitDir, { recursive: true });
            mkdirSync(otherWt, { recursive: true });
            mkdirSync(attackerWs, { recursive: true });
            writeFileSync(join(otherCommon, "HEAD"), "ref: refs/heads/main\n");
            writeFileSync(join(otherGitDir, "HEAD"), "ref: refs/heads/leaf\n");
            writeFileSync(join(otherGitDir, "commondir"), "../..\n");
            writeFileSync(join(otherGitDir, "gitdir"), `${join(otherWt, ".git")}\n`);
            writeFileSync(join(attackerWs, ".git"), `gitdir: ${otherGitDir}\n`);
            assert.equal(resolveLinkedWorktreeGitDirs(attackerWs), undefined);

            // 4. Symlink `.git` pointing to a file is rejected.
            const symWs = join(root, "symlink-ws");
            const realDotGit = join(root, "real-dotgit");
            mkdirSync(symWs, { recursive: true });
            writeFileSync(realDotGit, `gitdir: ${otherGitDir}\n`);
            symlinkSync(realDotGit, join(symWs, ".git"));
            assert.equal(resolveLinkedWorktreeGitDirs(symWs), undefined);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("reports windows_sandbox_failed when win32 probe throws", async () => {
        const manager = new SandboxManager("win32", {
            win32: {
                id: "windows-restricted",
                probe: async () => {
                    throw new Error("helper crashed");
                },
                wrap: async (spec) => ({ applied: false, backend: "windows-restricted", spec }),
            },
        });
        assert.deepEqual(await manager.getStatus(), {
            backend: "windows-restricted",
            available: false,
            reason: "windows_sandbox_failed",
            detail: "helper crashed",
        });
    });

    it("scopes shell sandbox denial detection to stderr and backend-specific signals", async () => {
        const makeManagerFor = (
            backend: "seatbelt" | "bwrap" | "windows-restricted",
            isolationLevel: "full" | "basic",
        ) =>
            new SandboxManager(process.platform, {
                [process.platform]: {
                    id: backend,
                    probe: async () => ({ backend, available: true, isolationLevel }),
                    wrap: async (spec: Parameters<SandboxStrategy["wrap"]>[0]) => ({
                        applied: true,
                        backend,
                        isolationLevel,
                        spec,
                    }),
                },
            });

        // Wrapper prefix on stdout (not stderr) must NOT trigger sandboxDenied.
        const stdoutPrefix = await runShell('echo "bwrap: simulated log on stdout"; exit 1', null, {
            cwd: tmpdir(),
            sandbox: { manager: makeManagerFor("bwrap", "full"), policy: makePolicy() },
        });
        assert.equal(
            (stdoutPrefix.details as { sandboxDenied?: boolean }).sandboxDenied,
            undefined,
        );

        // bwrap ignores generic EPERM; seatbelt matches EPERM; bwrap matches EROFS.
        const bwrapEperm = await runShell('echo "Operation not permitted" >&2; exit 1', null, {
            cwd: tmpdir(),
            sandbox: { manager: makeManagerFor("bwrap", "full"), policy: makePolicy() },
        });
        assert.equal((bwrapEperm.details as { sandboxDenied?: boolean }).sandboxDenied, undefined);

        const bwrapErofs = await runShell('echo "Read-only file system" >&2; exit 1', null, {
            cwd: tmpdir(),
            sandbox: { manager: makeManagerFor("bwrap", "full"), policy: makePolicy() },
        });
        assert.equal((bwrapErofs.details as { sandboxDenied?: boolean }).sandboxDenied, true);

        const seatbeltEperm = await runShell('echo "Operation not permitted" >&2; exit 1', null, {
            cwd: tmpdir(),
            sandbox: { manager: makeManagerFor("seatbelt", "full"), policy: makePolicy() },
        });
        assert.equal((seatbeltEperm.details as { sandboxDenied?: boolean }).sandboxDenied, true);

        // Windows read-only mode recognizes localized Chinese access-denied message.
        const winZhDeny = await runShell('echo "拒绝访问" >&2; exit 1', null, {
            cwd: tmpdir(),
            sandbox: {
                manager: makeManagerFor("windows-restricted", "basic"),
                policy: makePolicy({ readOnly: true }),
            },
        });
        assert.equal((winZhDeny.details as { sandboxDenied?: boolean }).sandboxDenied, true);
    });

    it("binds missing Linux protected files/dirs via ref-counted ephemeral placeholders and cleans them up", async () => {
        const root = mkdtempSync(join(tmpdir(), "taco-bwrap-ephem-"));
        const userHome = join(root, "home");
        const tacoDir = join(userHome, ".taco");
        const projectRoot = join(userHome, "repo");
        const commonDir = join(projectRoot, ".git");
        const gitDir = join(commonDir, "worktrees", "feat");
        const worktreeDir = join(projectRoot, ".taco", "worktrees", "feat");
        mkdirSync(tacoDir, { recursive: true });
        mkdirSync(join(commonDir, "objects"), { recursive: true });
        mkdirSync(join(commonDir, "refs"), { recursive: true });
        mkdirSync(gitDir, { recursive: true });
        mkdirSync(worktreeDir, { recursive: true });
        writeFileSync(join(commonDir, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feat\n");
        writeFileSync(join(gitDir, "commondir"), "../..\n");
        writeFileSync(join(gitDir, "gitdir"), `${join(worktreeDir, ".git")}\n`);
        writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`);
        const existingGitconfig = join(userHome, ".gitconfig");
        writeFileSync(existingGitconfig, "[user]\n\tname = KeepMe\n");

        const strategy = createLinuxBwrapStrategy({ resolveBinary: () => "/usr/bin/bwrap" });
        try {
            const policy = resolveWorkspaceSandboxPolicy({
                cwd: worktreeDir,
                home: tacoDir,
                userHome,
                platform: "linux",
                readConfig: () => ({
                    sandbox: { enabled: true },
                    commandPermissions: { mode: "ask", allowedDirectories: [userHome] },
                }),
            });

            const first = await strategy.wrap(makeSpec({ cwd: worktreeDir }), policy);
            assert.equal(first.applied, true);
            assert.ok(first.cleanup);
            const args = first.spec.args ?? [];
            for (const target of [
                join(gitDir, "config.worktree"),
                join(gitDir, "hooks"),
                join(userHome, ".config"),
                join(userHome, ".local", "bin"),
                join(userHome, ".cargo", "config.toml"),
                join(userHome, ".bashrc"),
                existingGitconfig,
            ]) {
                const canonical = canonicalizeSandboxPath(target) ?? target;
                const idx = args.indexOf(canonical);
                assert.ok(idx >= 1, `expected --ro-bind for ${canonical}`);
                assert.equal(args[idx - 1], "--ro-bind");
                assert.equal(args[idx + 1], canonical);
            }

            // Second overlapping wrap keeps placeholders alive until both clean up.
            const second = await strategy.wrap(makeSpec({ cwd: worktreeDir }), policy);
            assert.ok(second.cleanup);
            first.cleanup();
            assert.equal(existsSync(join(gitDir, "config.worktree")), true);
            assert.equal(existsSync(join(userHome, ".bashrc")), true);

            second.cleanup();
            assert.equal(existsSync(join(gitDir, "config.worktree")), false);
            assert.equal(existsSync(join(gitDir, "hooks")), false);
            assert.equal(existsSync(join(userHome, ".config")), false);
            assert.equal(existsSync(join(userHome, ".local", "bin")), false);
            assert.equal(existsSync(join(userHome, ".cargo", "config.toml")), false);
            assert.equal(existsSync(join(userHome, ".bashrc")), false);
            assert.equal(
                readFileSync(existingGitconfig, "utf8"),
                "[user]\n\tname = KeepMe\n",
                "pre-existing files must stay untouched",
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("invokes wrap cleanup on normal exit, error exit, and abort after wrap", async () => {
        let cleanups = 0;
        let abortDuringWrap: AbortController | undefined;
        const manager = new SandboxManager(process.platform, {
            [process.platform]: {
                id: "bwrap",
                probe: async () => ({ backend: "bwrap", available: true, isolationLevel: "full" }),
                wrap: async (spec: Parameters<SandboxStrategy["wrap"]>[0]) => {
                    abortDuringWrap?.abort();
                    return {
                        applied: true,
                        backend: "bwrap",
                        isolationLevel: "full",
                        spec,
                        cleanup: () => {
                            cleanups += 1;
                        },
                    };
                },
            },
        });
        await runShell("echo ok", null, {
            cwd: tmpdir(),
            sandbox: { manager, policy: makePolicy() },
        });
        assert.equal(cleanups, 1);

        await runShell("exit 1", null, {
            cwd: tmpdir(),
            sandbox: { manager, policy: makePolicy() },
        });
        assert.equal(cleanups, 2);

        abortDuringWrap = new AbortController();
        await assert.rejects(
            () =>
                runShell("echo nope", null, {
                    cwd: tmpdir(),
                    signal: abortDuringWrap?.signal,
                    sandbox: { manager, policy: makePolicy() },
                }),
            /aborted/i,
        );
        assert.equal(cleanups, 3);
    });

    it("never deletes a placeholder that was replaced, written to, or symlinked before cleanup", async () => {
        const root = mkdtempSync(join(tmpdir(), "taco-bwrap-identity-"));
        const userHome = join(root, "home");
        const tacoDir = join(userHome, ".taco");
        const realGitconfigTmp = join(root, "real-gitconfig");
        const symlinkTarget = join(root, "zshrc-target");
        mkdirSync(tacoDir, { recursive: true });
        writeFileSync(realGitconfigTmp, "[user]\n\tname = Real\n");
        writeFileSync(symlinkTarget, "# real zshrc\n");

        const strategy = createLinuxBwrapStrategy({ resolveBinary: () => "/usr/bin/bwrap" });
        try {
            const policy = resolveWorkspaceSandboxPolicy({
                cwd: userHome,
                home: tacoDir,
                userHome,
                platform: "linux",
                readConfig: () => ({ sandbox: { enabled: true } }),
            });
            const wrapped = await strategy.wrap(makeSpec({ cwd: userHome }), policy);
            assert.ok(wrapped.cleanup);

            const gitconfig = join(userHome, ".gitconfig");
            const bashrc = join(userHome, ".bashrc");
            const zshrc = join(userHome, ".zshrc");
            const profile = join(userHome, ".profile");
            assert.equal(existsSync(gitconfig), true);
            assert.equal(existsSync(bashrc), true);
            assert.equal(existsSync(zshrc), true);
            assert.equal(existsSync(profile), true);

            // 1. Atomic rename replacement (new inode, non-empty).
            renameSync(realGitconfigTmp, gitconfig);
            // 2. In-place write (same inode, non-empty).
            chmodSync(bashrc, 0o600);
            writeFileSync(bashrc, "export FOO=bar\n");
            // 3. Symlink replacement.
            unlinkSync(zshrc);
            symlinkSync(symlinkTarget, zshrc);

            wrapped.cleanup();

            assert.equal(readFileSync(gitconfig, "utf8"), "[user]\n\tname = Real\n");
            assert.equal(readFileSync(bashrc, "utf8"), "export FOO=bar\n");
            assert.equal(lstatSync(zshrc).isSymbolicLink(), true);
            assert.equal(existsSync(profile), false, "untouched placeholder must still be removed");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("does not let a stale cleanup delete a recreated newer-generation placeholder", async () => {
        const root = mkdtempSync(join(tmpdir(), "taco-bwrap-gen-"));
        const userHome = join(root, "home");
        const tacoDir = join(userHome, ".taco");
        mkdirSync(tacoDir, { recursive: true });
        const gitconfig = join(userHome, ".gitconfig");

        const strategy = createLinuxBwrapStrategy({ resolveBinary: () => "/usr/bin/bwrap" });
        try {
            const policy = resolveWorkspaceSandboxPolicy({
                cwd: userHome,
                home: tacoDir,
                userHome,
                platform: "linux",
                readConfig: () => ({ sandbox: { enabled: true } }),
            });
            const first = await strategy.wrap(makeSpec({ cwd: userHome }), policy);
            assert.ok(first.cleanup);
            assert.equal(existsSync(gitconfig), true);

            // External removal followed by a newer wrap creating generation 2.
            unlinkSync(gitconfig);
            const second = await strategy.wrap(makeSpec({ cwd: userHome }), policy);
            assert.ok(second.cleanup);
            assert.equal(existsSync(gitconfig), true);

            first.cleanup();
            assert.equal(
                existsSync(gitconfig),
                true,
                "stale cleanup must not delete generation 2 placeholder",
            );

            second.cleanup();
            assert.equal(existsSync(gitconfig), false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("short-circuits disabled policy resolution and reviewer context without touching workspace paths", async () => {
        const disabled = resolveWorkspaceSandboxPolicy({
            cwd: "/nonexistent/sandbox-fast-path",
            readConfig: () => ({ sandbox: { enabled: false } }),
        });
        assert.equal(disabled.enabled, false);
        assert.deepEqual(disabled.writableRoots, []);
        assert.deepEqual(disabled.denyReadFiles, []);

        let statusCalls = 0;
        const manager = {
            getStatus: async () => {
                statusCalls++;
                return { available: true, backend: "seatbelt", isolationLevel: "full" };
            },
        } as unknown as SandboxManager;
        let associatedCalls = 0;
        const resolvers = createWorkspaceSandboxResolvers({
            executionCwd: "/nonexistent/sandbox-fast-path",
            workspaceKey: "/nonexistent/sandbox-fast-path",
            getAssociatedRoots: () => {
                associatedCalls++;
                return [];
            },
            getSessionKind: () => "main",
            isIm: false,
            isBotScope: false,
            isMasterBot: () => false,
            isReadOnlyTurn: () => false,
            isUnattendedTurn: () => false,
            getImSandboxPolicy: () => ({ network: "deny" }),
            manager,
        });
        const ctx = await resolvers.resolveReviewerContext();
        assert.equal(ctx.network, "deny");
        assert.equal(associatedCalls, 0);
        assert.ok(statusCalls <= 1);
    });
});
