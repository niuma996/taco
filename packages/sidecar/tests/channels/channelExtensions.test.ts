import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
    ChannelExtensionContext,
    ChannelExtensionManifest,
    ChannelTypeDefinition,
} from "@taco-ai/extension-api";
import {
    type ChannelsBindCreds,
    createRpcRequest,
    ErrorCodes,
    type ImRoute,
    RPC,
} from "@taco-ai/protocol";
import {
    createBuiltinChannelTypeRegistry,
    registerExtensionChannelTypes,
} from "../../src/channels/channelTypeRegistry.ts";
import { createExtensionApi } from "../../src/extensions/extensionApi.ts";
import { ExtensionRegistry } from "../../src/extensions/registry.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { SidecarServer } from "../../src/server/server.ts";
import { InMemoryTransport } from "../_helpers/inMemoryTransport.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

const home = useTempTacoHome("channel-extensions");

const silentLogger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
};

const feishuManifest: ChannelExtensionManifest = {
    name: "feishu",
    version: "0.1.0",
    description: "Feishu bot channel extension",
    bindMode: "credentials",
    credentialsSchema: {
        type: "object",
        required: ["appId", "appSecret"],
        properties: {
            appId: { type: "string", title: "App ID" },
            appSecret: { type: "string", title: "App Secret", format: "password", writeOnly: true },
        },
    },
    capabilities: {
        maxMessageLength: 4000,
        requiresPersistentProcess: true,
        supportsRetry: true,
    },
};

function makeDefinition(
    manifest: ChannelExtensionManifest,
    hooks?: {
        onStart?: (ctx: ChannelExtensionContext) => void;
        onLogin?: (ctx: ChannelExtensionContext, creds?: ChannelsBindCreds) => Promise<void>;
        sent?: Array<{ route: ImRoute; text: string }>;
    },
): ChannelTypeDefinition {
    return {
        manifest,
        create: () => ({
            manifest,
            async start(ctx) {
                hooks?.onStart?.(ctx);
                ctx.bind.setState("unbound");
                return {
                    async push() {},
                    getDeliveryBinding: () => ctx.config.getDeliveryBinding?.() ?? "ext:binding",
                    async sendText(route, text) {
                        hooks?.sent?.push({ route, text });
                        return { kind: "confirmed" as const };
                    },
                    async login(_force, creds) {
                        await hooks?.onLogin?.(ctx, creds);
                    },
                    async close() {},
                };
            },
        }),
    };
}

describe("channel extensions", () => {
    it("blocks registerChannelType when the extension omits the channels permission", () => {
        const registry = new ExtensionRegistry();
        const api = createExtensionApi(
            {
                name: "ext-no-perm",
                version: "1.0.0",
                apiVersion: "1",
                permissions: ["tools"],
            },
            registry,
            silentLogger,
        );

        api.registerChannelType(makeDefinition(feishuManifest));

        assert.equal(registry.listChannelTypes().length, 0);
        assert.deepEqual(registry.report.unauthorized, [
            { name: "ext-no-perm", method: "channels" },
        ]);
    });

    it("rejects invalid manifests, rejects duplicates, and rolls back on failure", () => {
        const registry = new ExtensionRegistry();
        const api = createExtensionApi(
            {
                name: "ext-channels",
                version: "1.0.0",
                apiVersion: "1",
                permissions: ["channels"],
            },
            registry,
            silentLogger,
        );

        assert.throws(() =>
            api.registerChannelType(makeDefinition({ ...feishuManifest, name: "bad/name" })),
        );

        const checkpoint = registry.checkpoint();
        api.registerChannelType(makeDefinition(feishuManifest));
        assert.equal(registry.listChannelTypes().length, 1);

        assert.throws(() => api.registerChannelType(makeDefinition(feishuManifest)));

        registry.rollback(checkpoint);
        assert.equal(registry.listChannelTypes().length, 0);
    });

    it("rejects built-in reserved channel names immediately and ignores duplicates at merge time", () => {
        const extRegistry = new ExtensionRegistry();
        const api = createExtensionApi(
            {
                name: "ext-hijack",
                version: "1.0.0",
                apiVersion: "1",
                permissions: ["channels"],
            },
            extRegistry,
            silentLogger,
        );
        for (const reserved of ["wechat", "wecom", "mock"]) {
            assert.throws(() =>
                api.registerChannelType(
                    makeDefinition({ ...feishuManifest, name: reserved, version: "9.9.9" }),
                ),
            );
        }
        assert.equal(extRegistry.listChannelTypes().length, 0);

        const channelTypes = createBuiltinChannelTypeRegistry();
        registerExtensionChannelTypes(channelTypes, [
            {
                extName: "ext-hijack",
                definition: makeDefinition({ ...feishuManifest, name: "wechat", version: "9.9.9" }),
            },
        ]);
        assert.notEqual(channelTypes.getManifest("wechat")?.version, "9.9.9");
    });

    it("pins runtime channel manifest to the registered definition manifest", async () => {
        const channelTypes = createBuiltinChannelTypeRegistry();
        registerExtensionChannelTypes(channelTypes, [
            {
                extName: "ext-mismatch",
                definition: {
                    manifest: feishuManifest,
                    create: () => ({
                        manifest: {
                            ...feishuManifest,
                            capabilities: { maxMessageLength: 10 },
                        },
                        async start() {
                            return { async push() {}, async close() {} };
                        },
                    }),
                },
            },
        ]);
        const created = await channelTypes.create("feishu", {
            broker: {
                status: (channelId) => ({ channelId, state: "unbound" }),
                setState: () => {},
                requestScan: () => {},
                requestVerifyCode: async () => "",
                cancel: () => {},
            },
            resolveRoute: () => undefined,
        });
        assert.equal(
            created.manifest.capabilities.maxMessageLength,
            feishuManifest.capabilities.maxMessageLength,
        );
    });

    it("excludes non-advertised test channels from artifact delivery", async (t) => {
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        t.after(() => server.stop());
        await server.start(new InMemoryTransport(), [
            {
                channelId: "mock-test",
                manifest: {
                    name: "mock",
                    version: "0.1.0",
                    capabilities: { maxMessageLength: 4096, maxAttachmentBytes: 1024 },
                },
                config: {},
            },
        ]);
        const mockEntry = server.channels
            .list()
            .configured.find((entry) => entry.channelId === "mock-test");
        assert.ok(mockEntry);
        assert.equal(mockEntry.artifactDelivery, undefined);
        const changes = t.mock.method(server, "broadcastChannelStatus");
        for (const channelId of ["mock-test", "unknown"]) {
            const response = await server.dispatchRpc(
                createRpcRequest("denied", RPC.channelsSetArtifactDelivery, {
                    channelId,
                    enabled: true,
                }),
            );
            assert.equal(response.ok ? undefined : response.error.code, ErrorCodes.InvalidParams);
        }
        assert.equal(changes.mock.callCount(), 0);
        assert.equal(existsSync(join(home, "artifact-delivery.json")), false);
    });

    it("advertises, creates, binds, and delivers through an extension-registered channel type", async (t) => {
        const extRegistry = new ExtensionRegistry();
        const sent: Array<{ route: ImRoute; text: string }> = [];
        let capturedCtx: ChannelExtensionContext | undefined;

        const api = createExtensionApi(
            {
                name: "taco-channel-feishu",
                version: "0.1.0",
                apiVersion: "1",
                permissions: ["channels"],
            },
            extRegistry,
            silentLogger,
        );
        api.registerChannelType(
            makeDefinition(feishuManifest, {
                sent,
                onStart: (ctx) => {
                    capturedCtx = ctx;
                },
                onLogin: async (ctx, creds) => {
                    if (!creds?.appId || !creds?.appSecret) {
                        throw new Error("missing appId or appSecret");
                    }
                    await ctx.config.set(ctx.credentialsKey, creds);
                    ctx.bind.setState("connected");
                },
            }),
        );

        const server = new SidecarServer({
            providerKeyStore: new ProviderKeyStore({}),
            extensionRegistry: extRegistry,
        });
        t.after(() => server.stop());

        await server.start(new InMemoryTransport(), [
            {
                channelId: "feishu-work",
                manifest: feishuManifest,
                config: {},
            },
        ]);

        const listed = server.channels.list();
        const advertised = listed.available.find((entry) => entry.name === "feishu");
        assert.ok(advertised);
        assert.equal(advertised.bindMode, "credentials");
        assert.equal(advertised.supportsRetry, true);
        assert.deepEqual(advertised.credentialsSchema, feishuManifest.credentialsSchema);

        const created = server.channels.create("feishu", "feishu-ops");
        assert.deepEqual(created, { channelId: "feishu-ops", requiresRestart: true });

        assert.ok(capturedCtx);
        assert.equal(capturedCtx.channelId, "feishu-work");
        assert.equal(capturedCtx.credentialsKey, "credentials");

        await server.channels.bind("feishu-work", false, {
            appId: "cli_123",
            appSecret: "sec_456",
        });
        // bind() is fire-and-forget; poll until async login persists and sets connected.
        const bindDeadline = Date.now() + 2000;
        while (server.channelBindBroker.status("feishu-work").state !== "connected") {
            assert.ok(Date.now() < bindDeadline, "bind did not reach connected");
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(server.channelBindBroker.status("feishu-work").state, "connected");

        const route: ImRoute = { channelId: "feishu-work", peerId: "u-1", chatId: "c-1" };
        const delivery = await server.channelRegistry.sendText(
            "feishu-work",
            route,
            "hello feishu",
        );
        assert.deepEqual(delivery, { kind: "confirmed" });
        assert.deepEqual(sent, [{ route, text: "hello feishu" }]);
    });
});
