import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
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
    type UpgradeMarker,
    windowsPipeSlug,
    writeUpgradeMarker,
} from "../daemonPaths.ts";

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
