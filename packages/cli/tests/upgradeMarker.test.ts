/**
 * Upgrade-marker round-trip tests for the CLI side. Both CLI and sidecar
 * delegate to `@taco-ai/shared/daemonPaths`; these tests verify the CLI
 * wrapper surface and end-to-end compatibility with the sidecar reader.
 */

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    clearUpgradeMarker,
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

test("write + read round-trip preserves all fields", async () => {
    await withTmp(async (dir) => {
        const path = join(dir, "marker.json");
        const marker = sampleMarker();
        await writeUpgradeMarker(path, marker);
        const round = await readUpgradeMarker(path);
        deepStrictEqual(round, marker);
    });
});

test("readUpgradeMarker returns null for a missing file", async () => {
    await withTmp(async (dir) => {
        strictEqual(await readUpgradeMarker(join(dir, "missing.json")), null);
    });
});

test("readUpgradeMarker returns null + warns on malformed JSON", async () => {
    await withTmp(async (dir) => {
        const path = join(dir, "marker.json");
        await mkdir(dir, { recursive: true });
        await writeFile(path, "{not-json", "utf8");
        strictEqual(await readUpgradeMarker(path), null);
    });
});

test("clearUpgradeMarker is idempotent (missing file does not throw)", async () => {
    await withTmp(async (dir) => {
        await clearUpgradeMarker(join(dir, "missing.json"));
        const path = join(dir, "marker.json");
        await writeUpgradeMarker(path, sampleMarker());
        await clearUpgradeMarker(path);
        strictEqual(await readUpgradeMarker(path), null);
    });
});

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
        "@taco-ai/sidecar/src/upgrader/marker.ts"
    );
    await withTmp(async (dir) => {
        const path = join(dir, "marker.json");
        const marker = sampleMarker();
        await writeUpgradeMarker(path, marker);
        deepStrictEqual(await readSidecarMarker(path), marker);
    });
});
