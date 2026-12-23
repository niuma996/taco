import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import {
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rm,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import { describe, it, test } from "node:test";
import { MockChannel, MockChannelHandle } from "@taco-ai/builtin-channels/mock";
import { makeImCwd } from "@taco-ai/protocol";
import { ArtifactChannelSettings } from "../../src/artifacts/artifactChannelSettings.ts";
import { ArtifactDeliverer } from "../../src/artifacts/artifactDelivery.ts";
import {
    artifactExecution,
    isActiveArtifactOutput,
    revokeArtifactExecution,
    withArtifactExecution,
} from "../../src/artifacts/artifactOrigin.ts";
import type { Snapshot } from "../../src/artifacts/artifactStore.ts";
import { ArtifactStore } from "../../src/artifacts/artifactStore.ts";
import { chatPolicyKey } from "../../src/channels/imWorkspacePolicy.ts";
import { ChannelRegistry } from "../../src/channels/registry.ts";
import { makeImSessionsRoot } from "../../src/channels/virtualWorkspace.ts";

describe("artifactChannelSettings", () => {
    it("persists per-channel attachment preferences and honors the environment default", async () => {
        const home = await mkdtemp(join(tmpdir(), "taco-artifact-settings-"));
        const settings = new ArtifactChannelSettings(home, "wecom");
        assert.equal(settings.enabled("wecom"), true);
        assert.equal(settings.enabled("wechat"), false);

        await settings.set("wechat", true);
        await settings.set("wecom", false);

        const reloaded = new ArtifactChannelSettings(home, "wecom,wechat");
        assert.equal(reloaded.enabled("wechat"), true);
        assert.equal(reloaded.enabled("wecom"), false);
    });
});

describe("artifactDelivery", () => {
    const route = { channelId: "test-artifacts", peerId: "sender", chatId: "chat" };
    for (const scenario of [
        "binding changed",
        "unknown response",
        "crash during send",
        "disabled",
        "missing ZIP entry",
        "over channel limit",
        "no file capability",
        "unavailable",
    ] as const) {
        test(`artifact delivery does not resend after ${scenario}`, async (t) => {
            const root = await mkdtemp(join(tmpdir(), "artifact-delivery-"));
            await mkdir(join(root, "cwd"));
            const cwd = await realpath(join(root, "cwd"));
            await writeFile(join(cwd, "file.txt"), "example");
            const db = join(root, "store");
            const store = new ArtifactStore(db);
            const workspace = makeImCwd(route.channelId, route.peerId, route.chatId);
            const sessionId = "session";
            const zip = scenario === "missing ZIP entry";
            if (zip) {
                await mkdir(join(cwd, "result"));
                await writeFile(join(cwd, "result", "index.html"), "example");
            }
            const published = await store.publish({
                cwd,
                path: zip ? "result" : "file.txt",
                kind: zip ? "directory" : "file",
                workspace,
                sessionId,
                invocationId: "call",
                outbound: {
                    root: cwd,
                    target: { ...route, bindingId: "old" },
                    allowed: () => true,
                },
            });
            assert.equal(published.delivery?.status, "pending");
            if (scenario === "crash during send") await store.updateDelivery(published, "sending");
            if (zip) await rm(join(store.content(published), "index.html"));
            if (scenario === "unavailable")
                await store.updateDelivery(published, "pending", { attempts: 3 });
            const channels = new ChannelRegistry();
            const handle = new MockChannelHandle(scenario === "binding changed" ? "new" : "old");
            const channel = new MockChannel();
            if (scenario === "over channel limit" || scenario === "no file capability") {
                channels.register(
                    route.channelId,
                    {
                        ...channel,
                        start: (ctx) => channel.start(ctx),
                        manifest: {
                            ...channel.manifest,
                            capabilities: {
                                ...channel.manifest.capabilities,
                                maxAttachmentBytes:
                                    scenario === "over channel limit" ? 1 : undefined,
                            },
                        },
                    },
                    handle,
                );
            } else if (scenario !== "unavailable")
                channels.register(route.channelId, channel, handle);
            handle.scriptedFileResults.push({ kind: "unknown", code: "timeout" });
            const recovered = new ArtifactStore(db);
            const worker = new ArtifactDeliverer(
                recovered,
                channels,
                () => scenario !== "disabled",
            );
            t.after(async () => {
                await worker.stop();
                await rm(root, { recursive: true, force: true });
            });
            worker.start();
            await worker.drain();
            await worker.drain();
            assert.equal(handle.sentFiles.length, scenario === "unknown response" ? 1 : 0);
            assert.equal(
                (await recovered.inspect(workspace, sessionId, published.artifact.id))?.delivery,
                scenario === "unknown response" || scenario === "crash during send"
                    ? "unknown"
                    : scenario === "unavailable"
                      ? "pending"
                      : "failed",
            );
            if (scenario === "unavailable")
                assert.equal((await recovered.scan())[0]?.delivery?.attempts, 3);
            if (
                ["unknown response", "missing ZIP entry", "over channel limit"].includes(scenario)
            ) {
                assert.equal(handle.sent.length, 1);
                assert.equal(handle.sent[0]?.route.chatId, route.chatId);
                assert.match(
                    handle.sent[0]?.text ?? "",
                    scenario === "unknown response" ? /不会自动重发/ : /仍保留在 Taco 会话/,
                );
            } else assert.equal(handle.sent.length, 0);
        });
    }
});

describe("artifactRetention", () => {
    const future = Date.now() + 66 * 86400000;
    const old = new Date(future - 65 * 86400000);
    const age = (path: string) => utimes(path, old, old);
    async function fixture(t: TestContext) {
        t.mock.method(Date, "now", () => future);
        const home = await realpath(await mkdtemp(join(tmpdir(), "taco-retention-")));
        t.after(() => rm(home, { recursive: true, force: true }));
        const target = { channelId: "test", peerId: "p", chatId: "c", bindingId: "b" };
        const cwd = join(
            makeImSessionsRoot(home, target.channelId),
            "chats",
            chatPolicyKey(target),
            "scratch",
        );
        await mkdir(cwd, { recursive: true });
        const root = await mkdtemp(join(cwd, "artifact-output-"));
        const workspace = makeImCwd(target.channelId, target.peerId, target.chatId),
            sessionId = "s";
        const origin = { workspace, sessionId, target, root, operationId: "turn" };
        let days: number | undefined;
        const restart = () =>
            new ArtifactStore(join(home, "artifacts"), {
                home,
                retentionDays: () => days,
                isOutputActive: isActiveArtifactOutput,
            });
        const store = restart();
        const publish = (
            name: string,
            kind: "file" | "directory" = "file",
            allowed = () => false,
        ) =>
            store.publish({
                workspace,
                sessionId,
                cwd,
                path: relative(cwd, join(root, name)),
                kind,
                invocationId: name,
                outbound: { target, root, allowed },
            });
        const ageSnapshot = async (record: Snapshot) =>
            writeFile(
                join(dirname(store.content(record)), "record.json"),
                JSON.stringify({ ...record, createdAt: old.getTime() }),
            );
        return {
            store,
            root,
            cwd,
            restart,
            publish,
            origin,
            ageSnapshot,
            setDays: (value?: number) => {
                days = value;
            },
        };
    }

    test("retention is per publication, protects active turns, and survives independent snapshot expiration", async (t) => {
        const f = await fixture(t),
            file = join(f.root, "first.txt"),
            site = join(f.root, "site"),
            child = join(site, "index"),
            draft = join(f.root, "draft");
        await mkdir(site);
        for (const p of [file, child, draft]) await writeFile(p, "hello");
        await f.publish("first.txt");
        const dir = await f.publish("site", "directory");
        await f.ageSnapshot(dir);
        for (const p of [file, site, draft, f.root]) await age(p); // The child is still new.
        await utimes(child, new Date(future), new Date(future));
        const store = f.restart();
        const inspect = () => store.inspect(dir.workspace, dir.sessionId, dir.artifact.id);
        f.setDays(90);
        await store.sweep();
        assert.ok(await inspect());
        assert.ok(existsSync(file));
        f.setDays();
        await withArtifactExecution(f.origin, () => store.sweep());
        assert.ok(existsSync(file));
        assert.equal(await inspect(), undefined);
        assert.ok(!existsSync(store.content(dir)));
        await store.sweep();
        assert.ok(!existsSync(file));
        assert.ok(existsSync(child));
        assert.ok(existsSync(draft));
        await age(child);
        await store.sweep();
        assert.ok(!existsSync(site));
        assert.ok(existsSync(draft));
    });

    test("publishing the turn folder manages its published children, never a later draft or linked replacement", async (t) => {
        const f = await fixture(t),
            a = join(f.root, "a"),
            b = join(f.root, "b"),
            draft = join(f.root, "draft");
        await writeFile(a, "a");
        await writeFile(b, "b");
        await f.publish(".", "directory");
        await writeFile(draft, "keep");
        await rm(b);
        await symlink(draft, b);
        for (const p of [a, draft, f.root]) await age(p);
        await f.restart().sweep();
        assert.ok(!existsSync(a));
        assert.equal(await readFile(b, "utf8"), "keep");
        assert.ok(existsSync(draft));
    });

    test("revoke stops new delivery, preserves pending/sending snapshots, and does not disable source retention", async (t) => {
        const f = await fixture(t);
        for (const p of ["first", "second", "third"]) await writeFile(join(f.root, p), "hello");
        const records = await withArtifactExecution(f.origin, async () => {
            const origin = () =>
                artifactExecution(f.origin.workspace, f.origin.sessionId, f.origin.operationId);
            const allowed = () => origin()?.revoked === false;
            const first = await f.publish("first", "file", allowed),
                second = await f.publish("second", "file", allowed);
            revokeArtifactExecution(first.workspace, first.sessionId);
            assert.ok(origin()?.revoked);
            const third = await f.publish("third", "file", allowed);
            assert.equal(third.delivery, undefined);
            return [first, second, third] as const;
        });
        for (const r of records) {
            await f.ageSnapshot(r);
            await age(join(f.root, r.artifact.name));
        }
        await f.store.updateDelivery(records[1], "sending");
        const recovered = f.restart();
        await recovered.sweep();
        assert.ok(!existsSync(f.root));
        assert.deepEqual((await recovered.scan()).map((r) => r.delivery?.status).sort(), [
            "pending",
            "sending",
        ]);
        for (const r of records.slice(0, 2)) assert.ok(existsSync(recovered.content(r)));
        assert.ok(!existsSync(recovered.content(records[2])));
    });
});
