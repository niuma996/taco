import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { readFencedTextFile, writeFencedTextFile } from "../../src/runtime/subagent/acp/acpFs.ts";

describe("acpFs", () => {
    let root: string;
    let outside: string;
    before(() => {
        root = mkdtempSync(join(tmpdir(), "taco-acpfs-root-"));
        outside = mkdtempSync(join(tmpdir(), "taco-acpfs-outside-"));
        writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\nfour");
        writeFileSync(join(outside, "secret.txt"), "secret");
    });
    after(() => {
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    });

    const roots = () => [root];
    const read = (path: string, extra: { line?: number; limit?: number } = {}) =>
        readFencedTextFile({ sessionId: "s", path, ...extra }, roots());

    it("reads a file inside an allowed root", async () => {
        assert.deepEqual(await read(join(root, "a.txt")), {
            content: "one\ntwo\nthree\nfour",
        });
    });

    it("slices with a 1-based line and a limit", async () => {
        assert.deepEqual(await read(join(root, "a.txt"), { line: 2 }), {
            content: "two\nthree\nfour",
        });
        assert.deepEqual(await read(join(root, "a.txt"), { line: 2, limit: 2 }), {
            content: "two\nthree",
        });
        assert.deepEqual(await read(join(root, "a.txt"), { limit: 1 }), { content: "one" });
    });

    it("rejects reads outside the allowed roots", async () => {
        await assert.rejects(read(join(outside, "secret.txt")), /outside the allowed/);
        await assert.rejects(read(join(root, "..", "etc", "passwd")), /outside the allowed/);
    });

    it("rejects a symlink that escapes the root", async () => {
        symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
        await assert.rejects(read(join(root, "link.txt")), /outside the allowed/);
    });

    it("writes a new file into an existing nested directory", async () => {
        mkdirSync(join(root, "nested"));
        const target = join(root, "nested", "b.txt");
        await writeFencedTextFile({ sessionId: "s", path: target, content: "made" }, roots());
        assert.equal(await readFile(target, "utf-8"), "made");
    });

    it("writes a new file when nested parent directories do not exist yet", async () => {
        const target = join(root, "missing", "deep", "c.txt");
        await writeFencedTextFile({ sessionId: "s", path: target, content: "nested" }, roots());
        assert.equal(await readFile(target, "utf-8"), "nested");
    });

    it("rejects writes through a dangling symlink pointing outside the root", async () => {
        const dangling = join(root, "dangling-escape.txt");
        symlinkSync(join(outside, "escaped.txt"), dangling);
        await assert.rejects(
            writeFencedTextFile({ sessionId: "s", path: dangling, content: "pwned" }, roots()),
            /symlink/,
        );
    });

    it("rejects writes through a symlinked parent directory escaping the root", async () => {
        const linkedDir = join(root, "linked-outside");
        symlinkSync(outside, linkedDir);
        await assert.rejects(
            writeFencedTextFile(
                { sessionId: "s", path: join(linkedDir, "sub", "escaped.txt"), content: "pwned" },
                roots(),
            ),
            /outside the allowed/,
        );
    });

    it("resolves relative paths against cwd and rejects them when cwd is absent", async () => {
        assert.deepEqual(
            await readFencedTextFile({ sessionId: "s", path: "a.txt" }, roots(), root),
            {
                content: "one\ntwo\nthree\nfour",
            },
        );
        await assert.rejects(read("a.txt"), /must be absolute/);
    });

    it("overwrites an existing file inside the root", async () => {
        await writeFencedTextFile(
            { sessionId: "s", path: join(root, "a.txt"), content: "changed" },
            roots(),
        );
        assert.equal(await readFile(join(root, "a.txt"), "utf-8"), "changed");
    });

    it("rejects writes outside the allowed roots", async () => {
        await assert.rejects(
            writeFencedTextFile(
                { sessionId: "s", path: join(outside, "new.txt"), content: "x" },
                roots(),
            ),
            /outside the allowed/,
        );
        await assert.rejects(
            writeFencedTextFile(
                { sessionId: "s", path: join(root, "..", "escape.txt"), content: "x" },
                roots(),
            ),
            /outside the allowed/,
        );
    });
});
