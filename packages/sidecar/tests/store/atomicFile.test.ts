import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
    readWithBackupFallback,
    writeJsonAtomic,
    writeJsonAtomicSync,
    writeTextAtomic,
    writeTextAtomicSync,
} from "../../src/store/atomicFile.ts";

describe("atomicFile", () => {
    async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), "taco-atomic-test-"));
        try {
            return await fn(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    test("writeJsonAtomic round-trips an object", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "doc.json");
            await writeJsonAtomic(path, { id: "a", n: 1 });
            strictEqual(await readFile(path, "utf8"), '{"id":"a","n":1}');
        });
    });

    test("indent pretty-prints with the requested width", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "doc.json");
            await writeJsonAtomic(path, { id: "a" }, { indent: 2 });
            strictEqual(await readFile(path, "utf8"), '{\n  "id": "a"\n}');
        });
    });

    test("overwriting leaves no temp file behind", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "doc.json");
            await writeJsonAtomic(path, { v: 1 });
            await writeJsonAtomic(path, { v: 2 });
            deepStrictEqual(await readdir(dir), ["doc.json"]);
            deepStrictEqual(JSON.parse(await readFile(path, "utf8")), { v: 2 });
        });
    });

    test("concurrent writes to one path do not collide", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "doc.json");
            await Promise.all(
                Array.from({ length: 20 }, (_, index) => writeJsonAtomic(path, { index })),
            );
            const survivor = JSON.parse(await readFile(path, "utf8")) as { index: number };
            ok(survivor.index >= 0 && survivor.index < 20);
            deepStrictEqual(await readdir(dir), ["doc.json"]);
        });
    });

    test("secure writes are owner-only on unix", {
        skip: process.platform === "win32",
    }, async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "doc.json");
            await writeJsonAtomic(path, { secret: true }, { secure: true });
            const mode = (await stat(path)).mode & 0o777;
            strictEqual(mode, 0o600);
        });
    });

    test("a write into a missing directory rejects and cleans up nothing", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "missing", "doc.json");
            await rejects(writeTextAtomic(path, "x"), /ENOENT/);
        });
    });

    test("writeJsonAtomicSync round-trips with indent, trailing newline, and no leftover tmp", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "sync.json");
            writeJsonAtomicSync(path, { ok: true }, { indent: 2, trailingNewline: true });
            strictEqual(await readFile(path, "utf8"), '{\n  "ok": true\n}\n');
            deepStrictEqual(await readdir(dir), ["sync.json"]);
        });
    });

    test("writeTextAtomicSync throws on missing directory and leaves no tmp", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "missing", "sync.txt");
            throws(() => writeTextAtomicSync(path, "hello"), /ENOENT/);
            deepStrictEqual(await readdir(dir), []);
        });
    });

    test("durable: false skips fsync and still writes atomically", async () => {
        await withTmp(async (dir) => {
            const asyncPath = join(dir, "async.json");
            const syncPath = join(dir, "sync.json");
            await writeJsonAtomic(asyncPath, { ok: 1 }, { durable: false });
            writeJsonAtomicSync(syncPath, { ok: 2 }, { durable: false });
            deepStrictEqual(JSON.parse(await readFile(asyncPath, "utf8")), { ok: 1 });
            deepStrictEqual(JSON.parse(await readFile(syncPath, "utf8")), { ok: 2 });
            deepStrictEqual((await readdir(dir)).sort(), ["async.json", "sync.json"]);
        });
    });

    test("backupCount rotates rolling .bak.1..N files without leaving temps", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "doc.json");
            for (const v of [1, 2, 3, 4]) {
                await writeJsonAtomic(path, { v }, { backupCount: 3, secure: true });
            }
            const names = (await readdir(dir)).sort();
            deepStrictEqual(names, [
                "doc.json",
                "doc.json.bak.1",
                "doc.json.bak.2",
                "doc.json.bak.3",
            ]);
            deepStrictEqual(JSON.parse(await readFile(path, "utf8")), { v: 4 });
            deepStrictEqual(JSON.parse(await readFile(`${path}.bak.1`, "utf8")), { v: 3 });
            deepStrictEqual(JSON.parse(await readFile(`${path}.bak.2`, "utf8")), { v: 2 });
            deepStrictEqual(JSON.parse(await readFile(`${path}.bak.3`, "utf8")), { v: 1 });
            if (process.platform !== "win32") {
                strictEqual((await stat(`${path}.bak.1`)).mode & 0o777, 0o600);
            }
        });
    });

    test("sync backupCount rotates rolling .bak.1..N files", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "sync.json");
            for (const v of [1, 2, 3]) {
                writeJsonAtomicSync(path, { v }, { backupCount: 2 });
            }
            deepStrictEqual((await readdir(dir)).sort(), [
                "sync.json",
                "sync.json.bak.1",
                "sync.json.bak.2",
            ]);
            deepStrictEqual(JSON.parse(await readFile(path, "utf8")), { v: 3 });
            deepStrictEqual(JSON.parse(await readFile(`${path}.bak.1`, "utf8")), { v: 2 });
            deepStrictEqual(JSON.parse(await readFile(`${path}.bak.2`, "utf8")), { v: 1 });
        });
    });

    test("readWithBackupFallback reads primary, skips missing, and recovers from backups", async () => {
        await withTmp(async (dir) => {
            const path = join(dir, "state.json");
            strictEqual(await readWithBackupFallback(path, (raw) => JSON.parse(raw)), undefined);

            await writeJsonAtomic(path, { v: 1 }, { backupCount: 3 });
            await writeJsonAtomic(path, { v: 2 }, { backupCount: 3 });
            await writeJsonAtomic(path, { v: 3 }, { backupCount: 3 });

            const primary = await readWithBackupFallback<{ v: number }>(path, (raw) =>
                JSON.parse(raw),
            );
            deepStrictEqual(primary, { value: { v: 3 } });

            let sawPrimaryError = false;
            await writeFile(path, "{corrupt", "utf8");
            const fromBak1 = await readWithBackupFallback<{ v: number }>(
                path,
                (raw) => JSON.parse(raw),
                {
                    maxBackups: 3,
                    onPrimaryError: () => {
                        sawPrimaryError = true;
                    },
                },
            );
            strictEqual(sawPrimaryError, true);
            deepStrictEqual(fromBak1, { value: { v: 2 }, recoveredFrom: `${path}.bak.1` });

            await writeFile(`${path}.bak.1`, "{also-corrupt", "utf8");
            const fromBak2 = await readWithBackupFallback<{ v: number }>(path, (raw) =>
                JSON.parse(raw),
            );
            deepStrictEqual(fromBak2, { value: { v: 1 }, recoveredFrom: `${path}.bak.2` });

            await unlink(path);
            strictEqual(await readWithBackupFallback(path, (raw) => JSON.parse(raw)), undefined);
        });
    });
});
