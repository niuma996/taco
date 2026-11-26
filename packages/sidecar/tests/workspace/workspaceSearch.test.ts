import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import {
    listSearchFiles,
    MANIFEST_SAFE_DEFAULT_IGNORES,
    walkSearchFiles,
} from "../../src/workspace/workspaceSearch.ts";

function fixture(t: TestContext): string {
    const root = mkdtempSync(join(tmpdir(), "taco-workspace-search-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ["src", "node_modules", "target"]) mkdirSync(join(root, dir));
    for (const path of [
        "src/keep.ts",
        "src/skip.ts",
        ".hidden.ts",
        "node_modules/lib.ts",
        "target/keep.ts",
    ]) {
        writeFileSync(join(root, path), "");
    }
    return root;
}

test("batch search matches absolute patterns against the root ignore file without rewriting results", async (t) => {
    const root = fixture(t);
    const posixRoot = root.split(sep).join("/");
    const matches = await listSearchFiles(`${posixRoot}/**/*.ts`, {
        root,
        readText: async (path) => {
            assert.equal(path, join(root, ".gitignore"));
            return { ok: true, value: "/src/*.ts\r\n!/src/keep.ts\r\n" };
        },
    });
    assert.deepEqual(
        matches.sort(),
        ["src/keep.ts", "target/keep.ts"].map((name) => `${posixRoot}/${name}`),
    );
});

test("streaming search keeps its dotfile and default-exclusion options if .gitignore is unavailable", async (t) => {
    const root = fixture(t);
    const matches: string[] = [];
    for await (const path of walkSearchFiles("**/*.ts", {
        root,
        dot: true,
        ignores: MANIFEST_SAFE_DEFAULT_IGNORES,
        readText: async () => ({ ok: false }),
    })) {
        matches.push(path);
    }
    assert.deepEqual(matches.sort(), [".hidden.ts", "src/keep.ts", "src/skip.ts"]);
});
