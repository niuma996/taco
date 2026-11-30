/**
 * Built-in channel manifest names, resolved by ChannelTypeRegistry / ChannelFactory.
 *
 * Kept separate from the manifests so callers that only need the identifier
 * literals do not pull channel manifests or implementations into their import graph.
 */
export const CHANNEL_NAME_MOCK = "mock";
export const CHANNEL_NAME_WECHAT = "wechat";
export const CHANNEL_NAME_WECOM = "wecom";
