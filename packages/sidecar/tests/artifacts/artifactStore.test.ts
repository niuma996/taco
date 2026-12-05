import assert from "node:assert/strict";
import {
    mkdir,
    mkdtemp,
    readdir,
    rm,
    symlink,
    truncate,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { ArtifactStore } from "../../src/artifacts/artifactStore.ts";
import { createMutationGateHook } from "../../src/permissions/mutationGate.ts";
import { createPlanModeState, enterPlanMode } from "../../src/plan/planModeState.ts";
import { createPlanExitTool } from "../../src/tools/planExit.ts";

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

test("detects top-level index.html in directory artifacts and exposes localEntryPath on inspect", async (t) => {
    const f = await fixture(t);
    const siteDir = join(f.cwd, "walkthrough");
    await mkdir(siteDir);
    await writeFile(
        join(siteDir, "index.html"),
        "<!doctype html><script src='./index.js'></script>",
    );
    await writeFile(join(siteDir, "index.js"), "console.log('ok');");

    const record = await f.store.publish({ ...f, path: "walkthrough", kind: "directory" });
    assert.equal(record.artifact.htmlEntry, "index.html");
    const inspected = await f.store.inspect(f.workspace, f.sessionId, record.artifact.id);
    assert.ok(inspected?.localEntryPath?.endsWith(join("content", "index.html")));
    assert.ok(inspected?.previewRoute?.endsWith(`/${record.artifact.id}/index.html`));
    assert.deepEqual(inspected?.entries, ["index.html", "index.js"]);

    // Directory with only index.js (no index.html) has no htmlEntry or localEntryPath.
    const jsOnly = join(f.cwd, "js-only");
    await mkdir(jsOnly);
    await writeFile(join(jsOnly, "index.js"), "export default 1;");
    const jsRecord = await f.store.publish({
        ...f,
        invocationId: "i2",
        path: "js-only",
        kind: "directory",
    });
    assert.equal(jsRecord.artifact.htmlEntry, undefined);
    const jsInspected = await f.store.inspect(f.workspace, f.sessionId, jsRecord.artifact.id);
    assert.equal(jsInspected?.localEntryPath, undefined);
});

test("returns inline previews for SVG images, large single-file HTML, and Markdown", async (t) => {
    const f = await fixture(t);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>';
    await writeFile(join(f.cwd, "diagram.svg"), svg);
    const svgRec = await f.store.publish({
        ...f,
        invocationId: "svg",
        path: "diagram.svg",
        kind: "file",
    });
    const svgView = await f.store.inspect(f.workspace, f.sessionId, svgRec.artifact.id);
    assert.equal(svgView?.preview?.kind, "image");
    assert.equal(Buffer.from(svgView?.preview?.data ?? "", "base64").toString("utf8"), svg);

    // 300 KB HTML (exceeds legacy 256 KB text cap, fits 1 MB HTML cap)
    const bigHtml = `<!doctype html><p>${"a".repeat(300 * 1024)}</p>`;
    await writeFile(join(f.cwd, "report.html"), bigHtml);
    const htmlRec = await f.store.publish({
        ...f,
        invocationId: "html",
        path: "report.html",
        kind: "file",
    });
    const htmlView = await f.store.inspect(f.workspace, f.sessionId, htmlRec.artifact.id);
    assert.equal(htmlView?.preview?.kind, "text");
    assert.equal(htmlView?.preview?.data.length, bigHtml.length);
    assert.ok(htmlView?.previewRoute?.endsWith(`/${htmlRec.artifact.id}/report.html`));
});

test("sweep removes expired artifact-staging directories while keeping recent ones", async (t) => {
    const f = await fixture(t);
    const home = join(f.root, "taco-home");
    const store = new ArtifactStore(f.storage, { home });
    const oldDir = join(home, "artifact-staging", "old-session");
    const freshDir = join(home, "artifact-staging", "fresh-session");
    await mkdir(oldDir, { recursive: true });
    await mkdir(freshDir, { recursive: true });
    const oldFile = join(oldDir, "report.html");
    await writeFile(oldFile, "<h1>old</h1>");
    await writeFile(join(freshDir, "report.html"), "<h1>fresh</h1>");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(oldFile, tenDaysAgo, tenDaysAgo);
    await utimes(oldDir, tenDaysAgo, tenDaysAgo);

    await store.sweep();
    const remaining = await readdir(join(home, "artifact-staging"));
    assert.deepEqual(remaining, ["fresh-session"]);
});

test("supports session stagingRoot for out-of-repo deliverables while rejecting arbitrary absolute paths", async (t) => {
    const f = await fixture(t);
    const staging = join(f.root, "staging-s1");
    await mkdir(staging);
    const stagedFile = join(staging, "explore.html");
    await writeFile(stagedFile, "<h1>Architecture</h1>");
    const outsideFile = join(f.root, "escape.html");
    await writeFile(outsideFile, "<h1>Nope</h1>");

    const rec = await f.store.publish({
        ...f,
        path: stagedFile,
        kind: "file",
        stagingRoot: staging,
    });
    assert.equal(rec.artifact.name, "explore.html");
    assert.equal(rec.artifact.mimeType, "text/html");

    await assert.rejects(
        f.store.publish({
            ...f,
            invocationId: "bad",
            path: outsideFile,
            kind: "file",
            stagingRoot: staging,
        }),
        /workspace-relative/,
    );
});

test("planExit automatically snapshots .taco/plans/<slug>.md while general publish still blocks .taco", async (t) => {
    const f = await fixture(t);
    const plansDir = join(f.cwd, ".taco", "plans");
    await mkdir(plansDir, { recursive: true });
    const planFile = join(plansDir, "2026-12-05-abc123.md");
    await writeFile(planFile, "# Plan\n\n- Step 1\n");

    // Direct publishArtifact on .taco/ remains blocked by SENSITIVE.
    await assert.rejects(
        f.store.publish({ ...f, path: ".taco/plans/2026-12-05-abc123.md", kind: "file" }),
        /sensitive/,
    );

    const planState = createPlanModeState();
    enterPlanMode(planState, "2026-12-05-abc123");
    const planExit = createPlanExitTool(planState, f.cwd, f.store);
    const res = await planExit.execute(
        "tc-plan-1",
        {},
        undefined,
        {
            workspace: f.workspace,
            sessionId: f.sessionId,
            sessionKind: "main",
            env: { cwd: f.cwd },
        } as never,
        { invocationId: "inv-plan-1" } as never,
        {} as never,
    );
    const details = res.details as { artifact?: { id: string; mimeType: string; title?: string } };
    assert.ok(details.artifact, "expected planExit to attach a plan artifact");
    assert.equal(details.artifact.mimeType, "text/markdown");
    assert.equal(details.artifact.title, "Plan: 2026-12-05-abc123");
    const inspected = await f.store.inspect(f.workspace, f.sessionId, details.artifact.id);
    assert.equal(inspected?.preview?.kind, "text");
    assert.equal(inspected?.preview?.data, "# Plan\n\n- Step 1\n");
});

test("mutationGate allows planSafeWriteRoots even when plan mode is active", async (t) => {
    const f = await fixture(t);
    const staging = join(f.root, "artifact-staging");
    await mkdir(staging);
    const planState = createPlanModeState();
    enterPlanMode(planState, "2026-12-05-abc123");

    const gate = createMutationGateHook({
        root: f.cwd,
        planSafeWriteRoots: [staging],
        getPlanState: () => planState,
    });

    const allowed = await gate({
        toolName: "write",
        input: { path: join(staging, "walkthrough.html"), content: "<h1>Hi</h1>" },
    });
    assert.equal(allowed, undefined, "writes inside planSafeWriteRoots should bypass plan refusal");

    const blocked = await gate({
        toolName: "write",
        input: { path: "src/app.ts", content: "x" },
    });
    assert.equal(blocked?.block, true, "writes into the workspace remain blocked in plan mode");
});
