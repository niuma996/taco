import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { ArtifactStore } from "../../src/artifacts/artifactStore.ts";

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "taco-artifact-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = join(root, "workspace");
    await mkdir(cwd);
    const storage = join(root, "store");
    return {
        root,
        cwd,
        storage,
        store: new ArtifactStore(storage),
        workspace: cwd,
        sessionId: "s1",
        invocationId: "i1",
    };
}

test("publishes frozen bytes with durable idempotence and session isolation", async (t) => {
    const f = await fixture(t);
    await writeFile(join(f.cwd, "report.txt"), "original");
    const request = { ...f, path: "report.txt", kind: "file" as const };
    const published = await f.store.publish(request);
    await rm(join(f.cwd, "report.txt"));
    const restarted = new ArtifactStore(f.storage);
    assert.deepEqual((await restarted.publish(request)).artifact, published.artifact);
    assert.equal(
        (await restarted.inspect(f.workspace, f.sessionId, published.artifact.id))?.preview?.data,
        "original",
    );
    assert.equal(await restarted.inspect(f.workspace, "s2", published.artifact.id), undefined);
    await restarted.removeSession(f.workspace, f.sessionId);
    assert.equal(
        await restarted.inspect(f.workspace, f.sessionId, published.artifact.id),
        undefined,
    );
});

test("rejects workspace roots, links at any depth and sensitive entries", async (t) => {
    const f = await fixture(t);
    const outside = join(f.root, "other.txt");
    await writeFile(outside, "secret");
    await mkdir(join(f.cwd, "output"));
    await symlink(outside, join(f.cwd, "output", "secret"));
    await assert.rejects(f.store.publish({ ...f, path: ".", kind: "directory" }), /workspace root/);
    await assert.rejects(f.store.publish({ ...f, path: "output/secret", kind: "file" }), /link/);
    await assert.rejects(f.store.publish({ ...f, path: "output", kind: "directory" }), /link/);
    await rm(join(f.cwd, "output", "secret"));
    await writeFile(join(f.cwd, "output", ".env"), "secret");
    await assert.rejects(f.store.publish({ ...f, path: "output", kind: "directory" }), /sensitive/);
});

test("retains empty directories, refuses the wrong kind and honors cancellation", async (t) => {
    const f = await fixture(t);
    await mkdir(join(f.cwd, "empty"));
    await assert.rejects(f.store.publish({ ...f, path: "empty", kind: "file" }), /declared kind/);
    const request = { ...f, path: "empty", kind: "directory" as const };
    await assert.rejects(f.store.publish({ ...request, signal: AbortSignal.abort() }), {
        name: "AbortError",
    });
    const record = await f.store.publish(request);
    assert.deepEqual(
        (await f.store.inspect(f.workspace, f.sessionId, record.artifact.id))?.entries,
        [],
    );
});

test("enforces per-file, per-session and global byte budgets without leaving partial snapshots", async (t) => {
    const f = await fixture(t),
        path = "payload.txt",
        request = { ...f, path, kind: "file" as const };
    const file = join(f.cwd, path);
    await writeFile(file, "x");
    const first = await f.store.publish(request);
    const dir = dirname(f.store.content(first));
    const next = { ...request, invocationId: "next" };
    const mb = 1024 * 1024;
    await truncate(file, 48 * mb + 1);
    await assert.rejects(f.store.publish(next), /storage limit/);
    await writeFile(file, "x");
    // The store budgets from committed metadata, so these fixtures don't need to allocate a GiB.
    for (const [sessionId, size] of [
        [f.sessionId, 256 * mb],
        ["fresh-session", 1024 * mb],
    ] as const) {
        await writeFile(
            join(dir, "record.json"),
            JSON.stringify({ ...first, artifact: { ...first.artifact, size } }),
        );
        await assert.rejects(f.store.publish({ ...next, sessionId }), /storage limit/);
    }
    for (const scope of await readdir(f.storage))
        assert.ok((await readdir(join(f.storage, scope))).every((id) => id === first.artifact.id));
});

test("a file missing from its snapshot reads as unavailable, not a filesystem error", async (t) => {
    const f = await fixture(t);
    await writeFile(join(f.cwd, "lost.txt"), "lost");
    const record = await f.store.publish({ ...f, path: "lost.txt", kind: "file" });
    await rm(f.store.content(record));
    assert.equal(await f.store.read(f.workspace, f.sessionId, record.artifact.id, 0), undefined);
});
