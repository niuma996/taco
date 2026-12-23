import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { TestContext } from "node:test";
import { describe, test } from "node:test";
import { asWorkspaceId } from "@taco-ai/protocol";
import {
    containsWorkspacePath,
    workspaceAccessPath,
    workspacePathsOverlap,
} from "../../src/workspace/pathIdentity.ts";
import * as scopeModule from "../../src/workspace/workspaceScope.ts";
import {
    listSearchFiles,
    MANIFEST_SAFE_DEFAULT_IGNORES,
    walkSearchFiles,
} from "../../src/workspace/workspaceSearch.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

describe("pathIdentity", () => {
    test("access identity preserves missing descendants beneath symlinked ancestors", async () => {
        const temp = await mkdtemp(join(tmpdir(), "taco-path-identity-"));
        try {
            const root = await realpath(temp);
            const actual = join(root, "actual"),
                alias = join(root, "alias");
            await mkdir(actual);
            await symlink(actual, alias, process.platform === "win32" ? "junction" : "dir");
            assert.equal(
                workspaceAccessPath(join(alias, "missing", "child")),
                join(actual, "missing", "child"),
            );
            assert.equal(containsWorkspacePath(actual, join(actual, "..literal")), true);
            assert.equal(workspacePathsOverlap(actual, join(actual, "..", "sibling")), false);
            assert.equal(workspaceAccessPath("im://channel/peer/chat"), "im://channel/peer/chat");
            assert.equal(workspacePathsOverlap("im://channel/peer/chat", actual), false);
        } finally {
            await rm(temp, { recursive: true, force: true });
        }
    });
});

describe("workspaceSearch", () => {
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
});

describe("workspaceResources", () => {
    const root = useTempTacoHome("resource-owners");

    test("resource owners preserve local storage, execution and routing identities", async () => {
        const { resolveWorkspaceResourceOwners } = await import(
            "../../src/workspace/workspaceResources.ts"
        );
        const scope = scopeModule.createWorkspaceScope(
            asWorkspaceId("/route/alias"),
            "/session",
            "/execution",
        );
        assert.deepEqual(resolveWorkspaceResourceOwners(scope), {
            memory: "/session",
            checkpoint: "/execution",
            configCwd: "/execution",
        });
    });

    test("worktree resources share project memory and configuration but keep execution checkpoints", async () => {
        const { resolveWorkspaceResourceOwners } = await import(
            "../../src/workspace/workspaceResources.ts"
        );
        const scope = scopeModule.createWorkspaceScope(
            asWorkspaceId("/repo/.taco/worktrees/feature"),
            "/repo/.taco/worktrees/feature",
            "/repo/.taco/worktrees/feature",
            "/repo",
        );
        assert.deepEqual(resolveWorkspaceResourceOwners(scope), {
            memory: "/repo",
            checkpoint: "/repo/.taco/worktrees/feature",
            configCwd: "/repo",
        });
    });

    test("IM memory identity remains private when storage and execution are shared", async () => {
        const { resolveWorkspaceResourceOwners } = await import(
            "../../src/workspace/workspaceResources.ts"
        );
        const a = scopeModule.createWorkspaceScope(
            asWorkspaceId("im://channel/peer/a"),
            "/scratch",
            "/execution",
        );
        const b = scopeModule.createWorkspaceScope(
            asWorkspaceId("im://channel/peer/b"),
            "/scratch",
            "/execution",
        );
        const owners = [a, b].map(resolveWorkspaceResourceOwners);
        assert.notEqual(owners[0].memory, owners[1].memory);
        assert.equal(owners[0].checkpoint, owners[1].checkpoint);
    });

    test("store factory preserves legacy partitions and disabled resource choices", async () => {
        const { createWorkspaceStores, resolveWorkspaceResourceOwners } = await import(
            "../../src/workspace/workspaceResources.ts"
        );
        const { memoryProjectDir, checkpointStoragePaths } = await import(
            "../../src/workspace/storagePaths.ts"
        );
        const owners = resolveWorkspaceResourceOwners(
            scopeModule.createWorkspaceScope(asWorkspaceId("/project")),
        );
        const stores = createWorkspaceStores(owners);
        assert.equal(stores.memory.topicDir, memoryProjectDir("/project"));
        const meta = await stores.checkpoint?.create({
            sessionId: "s",
            label: "before",
            paths: [join(root, "absent")],
        });
        const { readFile } = await import("node:fs/promises");
        const envelope = JSON.parse(
            await readFile(checkpointStoragePaths("/project").indexPath, "utf8"),
        );
        assert.equal(envelope.checkpoints[0].id, meta?.id);
        const disabled = createWorkspaceStores(owners, {
            memoryEnabled: false,
            checkpointsEnabled: false,
        });
        assert.equal(disabled.memory.enabled, false);
        assert.equal(disabled.checkpoint, undefined);
    });

    test("storage paths retain distinct historical memory and checkpoint hashing", async () => {
        const { memoryProjectDir, checkpointStoragePaths } = await import(
            "../../src/workspace/storagePaths.ts"
        );
        const home = join(root, "lexical", "..", "storage");
        const identity = "D:\\project\\tree";
        const hash = (value: string) =>
            createHash("sha256").update(value).digest("hex").slice(0, 16);
        assert.equal(
            memoryProjectDir(identity, home),
            join(home, "memory", "projects", hash("D:/project/tree")),
        );
        assert.equal(
            checkpointStoragePaths(identity, home).root,
            join(home, "checkpoints", hash(identity)),
        );
    });
});
