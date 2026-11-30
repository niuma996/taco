import {
    type ChannelFactoryDeps,
    ChannelSdkMissingError,
    type ChannelTypeRegistry,
    createBuiltinChannelTypeRegistry,
    WechatSdkMissingError,
    WecomSdkMissingError,
} from "./channelTypeRegistry.ts";
import type { Channel } from "./types.ts";

export {
    type ChannelFactoryDeps,
    ChannelSdkMissingError,
    WechatSdkMissingError,
    WecomSdkMissingError,
};

/**
 * Registry-boundary factory. Delegates channel instantiation to a
 * `ChannelTypeRegistry` (defaulting to the built-in channel types).
 */
export class ChannelFactory {
    private readonly registry: ChannelTypeRegistry;

    constructor(
        private readonly deps?: ChannelFactoryDeps,
        registry: ChannelTypeRegistry = createBuiltinChannelTypeRegistry(),
    ) {
        this.registry = registry;
    }

    /**
     * @throws when the manifest name is unknown, when the factory was built
     *         without deps and a real channel is requested, or when the
     *         channel's optional SDK is missing.
     */
    async create(manifestName: string): Promise<Channel> {
        return this.registry.create(manifestName, this.deps);
    }
}
