/**
 * CLI-side upgrade-marker tests. The shared implementation is covered by
 * `packages/shared/tests/daemonPaths.test.ts` and the sidecar orchestrator
 * suite; this file keeps only the CLI wrapper surface and the cross-package
 * compatibility smoke check.
 */

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    markerTargetsInstall,
    readUpgradeMarker,
    writeUpgradeMarker,
} from "../lib/upgradeMarker.ts";
import type { UpgradeMarker } from "../lib/upgradeTypes.ts";

async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "taco-cli-marker-test-"));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

function sampleMarker(): UpgradeMarker {
    return {
        version: "0.2.0",
        staging_dir: "/tmp/staging/sidecar-darwin-arm64-0.2.0",
        live_dir: "/tmp/live/sidecar-darwin-arm64",
        written_at: "2026-01-01T00:00:00.000Z",
    };
}

test("writeUpgradeMarker creates the parent directory if missing", async () => {
    await withTmp(async (dir) => {
        const nested = join(dir, "nested", "deeper", "marker.json");
        await writeUpgradeMarker(nested, sampleMarker());
        ok(await readUpgradeMarker(nested));
    });
});

test("writeUpgradeMarker persists valid JSON (no leftover .tmp)", async () => {
    await withTmp(async (dir) => {
        const path = join(dir, "marker.json");
        await writeUpgradeMarker(path, sampleMarker());
        const raw = await readFile(path, "utf8");
        const parsed = JSON.parse(raw) as UpgradeMarker;
        strictEqual(parsed.version, "0.2.0");
        deepStrictEqual(await readdir(dir), ["marker.json"]);
    });
});

test("markerTargetsInstall matches only the marker's own live_dir", () => {
    const marker = sampleMarker();
    strictEqual(markerTargetsInstall(marker, "/tmp/live/sidecar-darwin-arm64"), true);
    // Same root via non-normalized spelling (trailing slash, `.` segment).
    strictEqual(markerTargetsInstall(marker, "/tmp/live/./sidecar-darwin-arm64/"), true);
    // A different installation sharing $TACO_HOME (e.g. desktop bundle).
    strictEqual(
        markerTargetsInstall(marker, "/Applications/Taco.app/Contents/Resources/sidecar"),
        false,
    );
    // Unknown own root → never claim the marker.
    strictEqual(markerTargetsInstall(marker, null), false);
    strictEqual(markerTargetsInstall(marker, undefined), false);
});

test("the sidecar's reader parses a marker the CLI wrote", async () => {
    // Both sides share `@taco-ai/shared/daemonPaths`; keep this smoke check
    // to verify the CLI and sidecar wrappers remain compatible end-to-end.
    const { readUpgradeMarker: readSidecarMarker } = await import(
        "@taco-ai/sidecar/src/upgrader/orchestrator.ts"
    );
    await withTmp(async (dir) => {
        const path = join(dir, "marker.json");
        const marker = sampleMarker();
        await writeUpgradeMarker(path, marker);
        deepStrictEqual(await readSidecarMarker(path), marker);
    });
});
