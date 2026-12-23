import assert, { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { asWorkspaceId } from "@taco-ai/protocol";
import type { UpgradeMarker } from "../daemonPaths.ts";
import {
    buildSidecarPidRecord,
    clearUpgradeMarker,
    computeInstallId,
    isPidAlive,
    parsePidFile,
    pidRecordIsStale,
    readUpgradeMarker,
    resolveTacoHome,
    resolveTacoRuntimeDir,
    sameInstallPath,
    windowsPipeSlug,
    writeUpgradeMarker,
} from "../daemonPaths.ts";
import { RPC } from "../rpcMethods.js";
import { createDefaultSidecarSpawn } from "../spawn.js";
import { TacoClient } from "../tacoClientNode.js";

describe("daemonPaths", () => {
    describe("daemonPaths", () => {
        test("resolveTacoHome resolves relative TACO_HOME and ignores blank env", () => {
            strictEqual(resolveTacoHome({ TACO_HOME: "  ./rel-home  " }), resolve("./rel-home"));
            strictEqual(resolveTacoHome({ TACO_HOME: "   " }), resolveTacoHome({}));
        });

        test("resolveTacoRuntimeDir prefers non-blank override", () => {
            strictEqual(resolveTacoRuntimeDir("/tmp/home", "/tmp/runtime"), "/tmp/runtime");
            strictEqual(resolveTacoRuntimeDir("/tmp/home", "  "), join("/tmp/home", "run"));
        });

        test("windowsPipeSlug matches Rust golden vector", () => {
            strictEqual(windowsPipeSlug("C:\\Users\\test\\.taco-dev\\run"), "3046aa052e73dbd5");
            strictEqual(windowsPipeSlug("//?/c:/Users/test/.taco-dev/run/"), "3046aa052e73dbd5");
        });

        test("windowsPipeSlug folds ASCII only, matching the Rust twin's make_ascii_lowercase", () => {
            strictEqual(
                windowsPipeSlug("C:\\Users\\ÜNDREA\\.taco-dev\\run"),
                windowsPipeSlug("c:\\users\\ÜNDREA\\.taco-dev\\run"),
            );
            ok(
                windowsPipeSlug("C:\\Users\\ÜNDREA\\.taco-dev\\run") !==
                    windowsPipeSlug("C:\\Users\\ündrea\\.taco-dev\\run"),
            );
        });

        test("computeInstallId and SidecarPidRecord round-trip through parsePidFile", () => {
            const id = computeInstallId("/repo/packages/sidecar/src", "/home/dev/.taco");
            strictEqual(id, "c8ffd7d5d75fcb04");
            const record = buildSidecarPidRecord(
                4242,
                id,
                "0.4.7",
                () => new Date("2026-12-03T00:00:00.000Z"),
            );
            const parsed = parsePidFile(JSON.stringify(record));
            deepStrictEqual(parsed, {
                pid: 4242,
                installId: id,
                startedAt: "2026-12-03T00:00:00.000Z",
                version: 1,
                sidecarVersion: "0.4.7",
            });
            strictEqual(pidRecordIsStale(parsed, id, "0.4.7"), false);
            strictEqual(pidRecordIsStale(parsed, id, "0.4.8"), true);
            strictEqual(pidRecordIsStale(parsed, "0000000000000000", "0.4.8"), false);
        });

        test("isPidAlive detects current process and rejects invalid pids", () => {
            strictEqual(isPidAlive(process.pid), true);
            strictEqual(isPidAlive(0), false);
            strictEqual(isPidAlive(-1), false);
            strictEqual(isPidAlive(1.5), false);
        });

        test("sameInstallPath normalizes redundant segments", () => {
            strictEqual(sameInstallPath("/tmp/a/b/..", "/tmp/a"), true);
            strictEqual(sameInstallPath("/tmp/a", "/tmp/b"), false);
        });

        test("upgrade marker write, read, malformed warn, and clear", async () => {
            const dir = await mkdtemp(join(tmpdir(), "taco-shared-marker-"));
            try {
                const filePath = join(dir, "nested", "upgrade-marker.json");
                strictEqual(await readUpgradeMarker(filePath), null);

                const marker: UpgradeMarker = {
                    version: "0.5.0",
                    staging_dir: "/tmp/staging",
                    live_dir: "/tmp/live",
                    written_at: "2026-12-03T00:00:00.000Z",
                };
                await writeUpgradeMarker(filePath, marker);
                deepStrictEqual(await readUpgradeMarker(filePath), marker);
                deepStrictEqual(await readdir(join(dir, "nested")), ["upgrade-marker.json"]);

                await writeFile(filePath, "{broken", "utf8");
                const warnings: string[] = [];
                strictEqual(await readUpgradeMarker(filePath, (msg) => warnings.push(msg)), null);
                ok(warnings.some((w) => w.includes("malformed marker")));

                await clearUpgradeMarker(filePath);
                strictEqual(await readUpgradeMarker(filePath), null);
                await clearUpgradeMarker(filePath);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        });
    });
});

describe("spawn", () => {
    function platform(t: TestContext, value: NodeJS.Platform) {
        const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
        assert.ok(descriptor);
        Object.defineProperty(process, "platform", { ...descriptor, value });
        t.after(() => Object.defineProperty(process, "platform", descriptor));
        for (const key of ["TACO_SIDECAR_CMD", "TACO_SIDECAR_ARGS", "TACO_SIDECAR_CWD"]) {
            const previous = process.env[key];
            delete process.env[key];
            t.after(() => {
                if (previous === undefined) delete process.env[key];
                else process.env[key] = previous;
            });
        }
    }

    test("Windows dev spawn loads TypeScript outside the repo with spaces in the path", (t) => {
        platform(t, "win32");
        const cwd = mkdtempSync(join(tmpdir(), "taco spawn # "));
        t.after(() => rmSync(cwd, { recursive: true, force: true }));
        const entry = join(cwd, "entry.ts");
        writeFileSync(entry, 'const value: string = "loaded"; console.log(value);');
        const { spawn } = createDefaultSidecarSpawn({ repoRoot: cwd });
        assert.equal(spawn.command, process.execPath);
        assert.equal(spawn.args[0], "--import");
        assert.equal(spawn.args[2], "packages/sidecar/src/index.ts");
        const result = spawnSync(spawn.command, [...spawn.args.slice(0, 2), entry], {
            cwd: spawn.cwd,
            env: spawn.env,
            encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), "loaded");
        assert.ok(spawn.args[1].startsWith("file:"));
        assert.ok(existsSync(fileURLToPath(spawn.args[1])));
    });

    test("Windows explicit command and argv bypass loader inference", (t) => {
        platform(t, "win32");
        const cwd = resolve("custom checkout");
        const { spawn } = createDefaultSidecarSpawn({
            command: "custom-sidecar.exe",
            args: ["entry with spaces.js"],
            repoRoot: cwd,
            env: { TACO_SPAWN_TEST: "override" },
        });
        assert.equal(spawn.command, "custom-sidecar.exe");
        assert.deepEqual(spawn.args, ["entry with spaces.js"]);
        assert.equal(spawn.cwd, cwd);
        assert.equal(spawn.env.TACO_SPAWN_TEST, "override");
    });

    test("Windows environment command overrides the default Node launcher", (t) => {
        platform(t, "win32");
        process.env.TACO_SIDECAR_CMD = "custom-sidecar.exe";
        process.env.TACO_SIDECAR_ARGS = "--stdio entry.js";
        const { spawn } = createDefaultSidecarSpawn();
        assert.equal(spawn.command, "custom-sidecar.exe");
        assert.deepEqual(spawn.args, ["--stdio", "entry.js"]);
    });

    for (const name of ["darwin", "linux"] as const) {
        test(`${name} keeps the existing tsx command and arguments`, (t) => {
            platform(t, name);
            const { spawn } = createDefaultSidecarSpawn();
            assert.equal(spawn.command, "tsx");
            assert.deepEqual(spawn.args, ["packages/sidecar/src/index.ts"]);
        });
    }
});

describe("tacoClientNodeAdapter", () => {
    interface Recorded {
        method: string;
        params: unknown;
    }

    /** Subclassed only to hook call(); the rest is constructed by super() via Object.assign. */
    class ThinClient extends TacoClient {
        readonly recorded: Recorded[] = [];
        override async call<TParams = unknown, TResult = unknown>(
            method: string,
            params?: TParams,
        ): Promise<TResult> {
            this.recorded.push({ method, params });
            return undefined as TResult;
        }
    }

    test("Node adapter: workspace param is ignored; call receives only (method, params)", async () => {
        const client = new ThinClient({ spawn: { command: "true", args: [] } });
        await client.sessionList({ workspace: asWorkspaceId("/ws/A") });
        await client.sessionList({ workspace: asWorkspaceId("/ws/B/different/path") });
        assert.equal(client.recorded.length, 2);
        assert.equal(client.recorded[0].method, RPC.sessionList);
        assert.deepEqual(client.recorded[0].params, { workspace: "/ws/A" });
        assert.equal(client.recorded[1].method, RPC.sessionList);
        assert.deepEqual(client.recorded[1].params, { workspace: "/ws/B/different/path" });
        // workspace is extracted from args by typedRpc factory → passed as call's 2nd param,
        // adapter discards it. If someone changes the adapter to call(method, workspace, params),
        // params here becomes a 3-tuple and deepEqual fails.
    });

    test("Node adapter: call and callProcess share a call() — process-level and workspace-level RPC converge in the Node single-instance model", async () => {
        const client = new ThinClient({ spawn: { command: "true", args: [] } });
        await client.settingsGet();
        await client.workspaceEnsure({ cwd: asWorkspaceId("/ws/X") });
        assert.equal(client.recorded.length, 2);
        assert.equal(client.recorded[0].method, RPC.settingsGet);
        assert.equal(client.recorded[0].params, undefined);
        assert.equal(client.recorded[1].method, RPC.workspaceEnsure);
        assert.deepEqual(client.recorded[1].params, { cwd: "/ws/X" });
    });

    test("Node adapter:sessionCreate object 形状透传 workspace", async () => {
        const client = new ThinClient({ spawn: { command: "true", args: [] } });
        await client.sessionCreate({
            workspace: asWorkspaceId("/w"),
            initialPrompt: "hi",
            thinkingLevel: "low",
        });
        assert.deepEqual(client.recorded[0].params, {
            workspace: "/w",
            initialPrompt: "hi",
            thinkingLevel: "low",
        });
    });
});
