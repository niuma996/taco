import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MockChannel, MockChannelHandle } from "@taco-ai/builtin-channels/mock";
import { makeImCwd } from "@taco-ai/protocol";
import { ArtifactDeliverer } from "../../src/artifacts/artifactDelivery.ts";
import { ArtifactStore } from "../../src/artifacts/artifactStore.ts";
import { ChannelRegistry } from "../../src/channels/registry.ts";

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
            outbound: { root: cwd, target: { ...route, bindingId: "old" }, allowed: () => true },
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
                            maxAttachmentBytes: scenario === "over channel limit" ? 1 : undefined,
                        },
                    },
                },
                handle,
            );
        } else if (scenario !== "unavailable") channels.register(route.channelId, channel, handle);
        handle.scriptedFileResults.push({ kind: "unknown", code: "timeout" });
        const recovered = new ArtifactStore(db);
        const worker = new ArtifactDeliverer(recovered, channels, () => scenario !== "disabled");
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
        if (["unknown response", "missing ZIP entry", "over channel limit"].includes(scenario)) {
            assert.equal(handle.sent.length, 1);
            assert.equal(handle.sent[0]?.route.chatId, route.chatId);
            assert.match(
                handle.sent[0]?.text ?? "",
                scenario === "unknown response" ? /不会自动重发/ : /仍保留在 Taco 会话/,
            );
        } else assert.equal(handle.sent.length, 0);
    });
}
