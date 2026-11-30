import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MockChannel, MockChannelHandle } from "@taco-ai/builtin-channels/mock";
import {
    type ArtifactSummary,
    asSessionId,
    asWorkspaceId,
    createRpcRequest,
    ErrorCodes,
    makeImCwd,
    RPC,
    type SessionHistory,
} from "@taco-ai/protocol";
import { DefaultChannelContext } from "../../src/channels/ingress.ts";
import { createLogger } from "../../src/lib/logger.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

useTempTacoHome("artifact-integration");

async function eventually(check: () => boolean) {
    for (let i = 0; i < 80; i++) {
        if (check()) return;
        await delay(100);
    }
    assert.fail("Delivery did not settle");
}

for (const ingress of ["Work", "legacy"] as const) {
    test(`inbound ${ingress} exports one file and one ZIP to its original chat, but desktop prompts do not`, {
        timeout: 20000,
    }, async (t) => {
        const original = process.env.TACO_ARTIFACT_CHANNELS;
        const channelId = `artifact-mock-${ingress.toLowerCase()}`;
        process.env.TACO_ARTIFACT_CHANNELS = channelId;
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        t.after(async () => {
            if (original === undefined) delete process.env.TACO_ARTIFACT_CHANNELS;
            else process.env.TACO_ARTIFACT_CHANNELS = original;
            await server.stop();
        });
        await server.start(new InMemoryTransport());
        const channel = new MockChannel();
        const route = { channelId, peerId: "sender", chatId: "group" };
        const handle = new MockChannelHandle("test-binding");
        server.channelRegistry.register(route.channelId, channel, handle);
        await server.setImChannelDefault(route.channelId, {
            tools: { fsTools: "allow" },
            executionDir: { mode: "per-chat" },
        });
        const workspace = asWorkspaceId(makeImCwd(route.channelId, route.peerId, route.chatId));
        const runtime = await server.ensureWorkspace(workspace);
        const faux = fauxProvider({ provider: "faux", tokensPerSecond: 5000 });
        runtime.models.setProvider(faux.provider);
        runtime.setDefaultModel(faux.getModel().id, "faux");
        faux.setResponses([
            async (context) => {
                const output = JSON.stringify(context.messages).match(
                    /artifact-output-[A-Za-z0-9]+/,
                )?.[0];
                assert.ok(output, "trusted inbound turn supplies an isolated output root");
                await writeFile(join(runtime.executionCwd, output, "hello.txt"), "inbound bytes");
                await mkdir(join(runtime.executionCwd, output, "site"));
                await writeFile(
                    join(runtime.executionCwd, output, "site", "index.txt"),
                    "ZIP bytes",
                );
                return fauxAssistantMessage([
                    fauxToolCall("publish_artifact", { kind: "file", path: `${output}/hello.txt` }),
                    fauxToolCall("publish_artifact", { kind: "directory", path: `${output}/site` }),
                ]);
            },
            fauxAssistantMessage([fauxText("Done")]),
        ]);
        const workContext = server.buildChannelContext(route.channelId);
        const router = server.conversationRouterView;
        assert.ok(router);
        const ctx =
            ingress === "Work"
                ? workContext
                : new DefaultChannelContext(
                      route.channelId,
                      server,
                      router,
                      workContext.config,
                      createLogger("artifact-test"),
                      server.inbox,
                      () => handle.getDeliveryBinding(),
                  );
        const inbound = {
            ...route,
            bindingId: "test-binding",
            platformMessageId: `request-${ingress}`,
            text: "send me two artifacts",
        };
        const { sessionId: sid } = await ctx.ingress.submit(inbound);
        const sessionId = asSessionId(sid);
        await eventually(
            () =>
                handle.sentFiles.length === 2 &&
                (ingress === "legacy" ||
                    handle.sent.some((message) => message.text.includes("Done"))),
        );
        const file = handle.sentFiles.find((entry) => entry.file.fileName === "hello.txt");
        const zip = handle.sentFiles.find((entry) => entry.file.fileName === "site.zip");
        assert.deepEqual(file?.route, route);
        assert.deepEqual(zip?.route, route);
        assert.equal(file?.file.data.toString(), "inbound bytes");
        assert.equal(zip?.file.data.subarray(0, 4).toString("hex"), "504b0304");
        assert.ok(zip?.file.data.includes("index.txt"));
        await ctx.ingress.submit(inbound);
        await writeFile(join(runtime.executionCwd, "local.txt"), "desktop bytes");
        faux.setResponses([
            fauxAssistantMessage([
                fauxToolCall("publish_artifact", { kind: "file", path: "local.txt" }),
            ]),
            fauxAssistantMessage([fauxText("Local")]),
        ]);
        assert.ok(
            (
                await server.dispatchRpc({
                    id: "local",
                    method: RPC.sessionPrompt,
                    params: { workspace, sessionId, text: "Local only" },
                })
            ).ok,
        );
        const history = await server.dispatchRpc(
            createRpcRequest("history", RPC.sessionHistory, { workspace, sessionId }),
        );
        assert.ok(history.ok);
        const summaries = (history.result as SessionHistory).entries.flatMap(({ payload }) => {
            const result = payload as
                | { role?: string; details?: { artifact?: ArtifactSummary } }
                | undefined;
            return result?.role === "toolResult" && result.details?.artifact
                ? [result.details.artifact]
                : [];
        });
        assert.deepEqual(summaries.map(({ name }) => name).sort(), [
            "hello.txt",
            "local.txt",
            "site",
        ]);
        const artifact = summaries.find(({ name }) => name === "hello.txt");
        assert.ok(artifact);
        const view = await server.dispatchRpc(
            createRpcRequest("inspect", RPC.artifactInspect, {
                workspace,
                sessionId,
                artifactId: artifact.id,
            }),
        );
        assert.ok(view.ok);
        assert.deepEqual(view.result, {
            artifact,
            delivery: "confirmed",
            preview: { kind: "text", data: "inbound bytes" },
        });
        const crossSession = await server.dispatchRpc(
            createRpcRequest("cross-session", RPC.artifactInspect, {
                workspace,
                sessionId: asSessionId("other"),
                artifactId: artifact.id,
            }),
        );
        assert.equal(crossSession.ok ? undefined : crossSession.error.code, ErrorCodes.NotFound);
        assert.equal(handle.sentFiles.length, 2);
    });
}

test("IM publish_artifact tool injection follows artifact delivery toggle and per-chat policy", async (t) => {
    const original = process.env.TACO_ARTIFACT_CHANNELS;
    delete process.env.TACO_ARTIFACT_CHANNELS;
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    t.after(async () => {
        if (original === undefined) delete process.env.TACO_ARTIFACT_CHANNELS;
        else process.env.TACO_ARTIFACT_CHANNELS = original;
        await server.stop();
    });
    await server.start(new InMemoryTransport());
    server.channels.create("wechat", "wechat");
    const channel = new MockChannel();
    const handle = new MockChannelHandle("test-binding");
    server.channelRegistry.register("wechat", channel, handle);
    const workspace = asWorkspaceId(makeImCwd("wechat", "sender", "chat"));

    // 1. Default (toggle off, shared executionDir, fsTools deny): tool absent.
    const wsDefault = await server.ensureWorkspace(workspace);
    assert.ok(!wsDefault.tools.some((tool) => tool.name === "publish_artifact"));

    // 2. Policy allows fsTools + per-chat, but toggle still off: tool still absent.
    await server.setImChannelDefault("wechat", {
        tools: { fsTools: "allow" },
        executionDir: { mode: "per-chat" },
    });
    const wsToggleOff = await server.ensureWorkspace(workspace);
    assert.ok(!wsToggleOff.tools.some((tool) => tool.name === "publish_artifact"));

    // 3. Turn toggle on via RPC -> invalidates cached IM workspace -> tool injected.
    const enableRes = await server.dispatchRpc(
        createRpcRequest("enable-artifacts", RPC.channelsSetArtifactDelivery, {
            channelId: "wechat",
            enabled: true,
        }),
    );
    assert.ok(enableRes.ok);
    const wsEnabled = await server.ensureWorkspace(workspace);
    assert.ok(wsEnabled.tools.some((tool) => tool.name === "publish_artifact"));

    // 4. Switch executionDir back to shared -> tool removed even with toggle on.
    await server.setImChannelDefault("wechat", {
        tools: { fsTools: "allow" },
        executionDir: { mode: "shared" },
    });
    const wsShared = await server.ensureWorkspace(workspace);
    assert.ok(!wsShared.tools.some((tool) => tool.name === "publish_artifact"));

    // 5. Restore per-chat, then turn toggle off via RPC -> tool removed.
    await server.setImChannelDefault("wechat", {
        tools: { fsTools: "allow" },
        executionDir: { mode: "per-chat" },
    });
    assert.ok(
        (await server.ensureWorkspace(workspace)).tools.some(
            (tool) => tool.name === "publish_artifact",
        ),
    );
    const disableRes = await server.dispatchRpc(
        createRpcRequest("disable-artifacts", RPC.channelsSetArtifactDelivery, {
            channelId: "wechat",
            enabled: false,
        }),
    );
    assert.ok(disableRes.ok);
    assert.ok(
        !(await server.ensureWorkspace(workspace)).tools.some(
            (tool) => tool.name === "publish_artifact",
        ),
    );
});
