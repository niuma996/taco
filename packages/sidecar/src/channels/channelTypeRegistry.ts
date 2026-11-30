import type {
    Channel,
    ChannelBindBrokerLike,
    ChannelManifest,
    ChannelRouteResolver,
    ChannelSdkSpec,
} from "@taco-ai/builtin-channels/contract";
import { MockChannel, mockChannelManifest } from "@taco-ai/builtin-channels/mock";
import { wechatChannelManifest } from "@taco-ai/builtin-channels/wechat/manifest";
import { wecomChannelManifest } from "@taco-ai/builtin-channels/wecom/manifest";
import { builtinChannelHost } from "./builtinHosts.ts";
import { channelSdkInstallHint, loadChannelSdk } from "./channelSdk.ts";

/** Dependencies real channels need beyond their ChannelContext. Optional so
 *  tests can construct a factory that only resolves `mock`. */
export interface ChannelFactoryDeps {
    broker: ChannelBindBrokerLike;
    /** Resolves the IM route triple (channelId, peerId, chatId) for a session
     *  so a push frame can address the platform peer; also drives broadcast
     *  routing on channels that implement listPeers. */
    resolveRoute: ChannelRouteResolver;
    /** Optional: peers routed through a channel, for broadcasting workspace-
     *  dimensioned notices (e.g. the policy interrupt notice) to all peers. */
    listPeers?: (channelId: string) => string[];
}

/** Coded base error when a channel's optional runtime SDK is missing. */
export class ChannelSdkMissingError extends Error {
    readonly channelName: string;
    readonly sdk: ChannelSdkSpec;

    constructor(channelName: string, sdk: ChannelSdkSpec, cause: unknown) {
        super(channelSdkInstallHint(channelName, sdk));
        this.name = "ChannelSdkMissingError";
        this.channelName = channelName;
        this.sdk = sdk;
        this.cause = cause;
    }
}

/** Thrown by create("wechat") when the @wechatbot/wechatbot SDK is not installed. */
export class WechatSdkMissingError extends ChannelSdkMissingError {
    constructor(cause: unknown) {
        super(
            wechatChannelManifest.name,
            wechatChannelManifest.optionalSdk as ChannelSdkSpec,
            cause,
        );
        this.name = "WechatSdkMissingError";
    }
}

/** Thrown by create("wecom") when the @wecom/aibot-node-sdk SDK is not installed. */
export class WecomSdkMissingError extends ChannelSdkMissingError {
    constructor(cause: unknown) {
        super(wecomChannelManifest.name, wecomChannelManifest.optionalSdk as ChannelSdkSpec, cause);
        this.name = "WecomSdkMissingError";
    }
}

export interface ChannelTypeRegistration {
    readonly manifest: ChannelManifest;
    /** Advertise in `channels.list` and allow `channels.create`. False for test-only channels (`mock`). */
    readonly advertised?: boolean;
    create(deps?: ChannelFactoryDeps): Channel | Promise<Channel>;
}

/**
 * Dynamic registry of channel types (manifest + factory).
 *
 * Built-in channels register at startup; future channel extensions will
 * register into the same table without modifying ChannelFactory or ChannelControl.
 */
export class ChannelTypeRegistry {
    private readonly types = new Map<string, ChannelTypeRegistration>();

    register(entry: ChannelTypeRegistration): void {
        this.types.set(entry.manifest.name, entry);
    }

    get(name: string): ChannelTypeRegistration | undefined {
        return this.types.get(name);
    }

    getManifest(name: string): ChannelManifest | undefined {
        return this.types.get(name)?.manifest;
    }

    listAdvertised(): ChannelManifest[] {
        const result: ChannelManifest[] = [];
        for (const entry of this.types.values()) {
            if (entry.advertised !== false) result.push(entry.manifest);
        }
        return result;
    }

    findOptionalSdk(name: string): ChannelSdkSpec | undefined {
        return this.types.get(name)?.manifest.optionalSdk;
    }

    async create(name: string, deps?: ChannelFactoryDeps): Promise<Channel> {
        const entry = this.types.get(name);
        if (!entry) throw new Error(`unknown channel manifest: ${name}`);
        return entry.create(deps);
    }
}

/** Builds a registry pre-populated with all built-in channel types. */
export function createBuiltinChannelTypeRegistry(): ChannelTypeRegistry {
    const registry = new ChannelTypeRegistry();

    registry.register({
        manifest: mockChannelManifest,
        advertised: false,
        create: () => new MockChannel(),
    });

    registry.register({
        manifest: wechatChannelManifest,
        advertised: true,
        create: async (deps) => {
            if (!deps) {
                throw new Error(
                    `channel ${wechatChannelManifest.name} requires factory dependencies`,
                );
            }
            let mod: typeof import("@taco-ai/builtin-channels/wechat");
            try {
                // Import the external SDK dynamically too: a static SDK
                // import in a bundled channel is hoisted to sidecar startup.
                await loadChannelSdk(wechatChannelManifest.name, wechatChannelManifest.optionalSdk);
                mod = await import("@taco-ai/builtin-channels/wechat");
            } catch (e) {
                throw new WechatSdkMissingError(e);
            }
            return new mod.WeChatChannel({
                broker: deps.broker,
                resolveRoute: deps.resolveRoute,
                listPeers: deps.listPeers,
                host: builtinChannelHost,
            });
        },
    });

    registry.register({
        manifest: wecomChannelManifest,
        advertised: true,
        create: async (deps) => {
            if (!deps) {
                throw new Error(
                    `channel ${wecomChannelManifest.name} requires factory dependencies`,
                );
            }
            let mod: typeof import("@taco-ai/builtin-channels/wecom");
            try {
                await loadChannelSdk(wecomChannelManifest.name, wecomChannelManifest.optionalSdk);
                mod = await import("@taco-ai/builtin-channels/wecom");
            } catch (e) {
                throw new WecomSdkMissingError(e);
            }
            return new mod.WeComChannel({
                broker: deps.broker,
                resolveRoute: deps.resolveRoute,
                host: builtinChannelHost,
            });
        },
    });

    return registry;
}
