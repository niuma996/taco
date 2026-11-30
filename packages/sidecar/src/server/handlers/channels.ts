/**
 * channels.* handlers — IM channel listing and binding.
 *
 * Credentials never appear in a result: `configured` is a boolean and the
 * token stays in the channel's own state file.
 */

import type {
    ChannelsBindResult,
    ChannelsCreateResult,
    ChannelsListConversationsResult,
    ChannelsListResult,
    ChannelsSubmitVerifyCodeResult,
    ChannelsUnbindResult,
} from "@taco-ai/protocol";
import { asSessionId, asWorkspaceId, ErrorCodes, makeImCwd } from "@taco-ai/protocol";
import { WechatSdkMissingError, WecomSdkMissingError } from "../../channels/channelFactory.ts";
import { installChannelSdk } from "../../channels/channelSdk.ts";
import type { ChannelControl, ServerRpcSurface } from "../../runtime/serverRpcSurface.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";

/** Channels are wired at startup; absent means this host does not support them. */
function requireChannels(server: ServerRpcSurface): ChannelControl {
    if (!server.channels) {
        throw new RpcHandlerError(
            ErrorCodes.InvalidState,
            "channels are not available on this server",
        );
    }
    return server.channels;
}

export function registerChannelsHandlers(): void {
    registerMethod("channelsSetArtifactDelivery", false, async ({ server, params }) => {
        try {
            return await requireChannels(server).setArtifactDelivery(
                params.channelId,
                params.enabled,
            );
        } catch (error) {
            throw new RpcHandlerError(
                ErrorCodes.InvalidParams,
                error instanceof Error ? error.message : String(error),
            );
        }
    });

    registerMethod(
        "channelsInstallSdk",
        false,
        async ({ server, params }) => {
            const entry = requireChannels(server)
                .list()
                .configured.find((channel) => channel.channelId === params.channelId);
            if (!entry) throw new RpcHandlerError(ErrorCodes.InvalidParams, "unknown channelId");
            await installChannelSdk(entry.name);
            return { requiresRestart: true };
        },
        { command: true },
    );
    registerMethod(
        "channelsList",
        false,
        async ({ server }) => requireChannels(server).list() satisfies ChannelsListResult,
    );

    registerMethod("channelsListConversations", false, async ({ server, params }) => {
        const channelId = params.channelId;
        const listed = requireChannels(server).listConversations(channelId).conversations;
        // One config refresh for the whole list instead of one per conversation.
        // Reading a route's name/updatedAt needs its workspace runtime, which
        // stays resident for the process lifetime (no idle eviction). That is
        // accepted here: listed routes are the ones the user sees, and a route
        // with a live session already has a runtime. Routes found stale are
        // removed below, which drops them from later lists.
        if (listed.length > 0) await server.refreshConfiguration();
        const checked = await Promise.all(
            listed.map(async (conversation) => {
                const cwd = makeImCwd(
                    conversation.channelId,
                    conversation.peerId,
                    conversation.chatId,
                );
                const runtime = await server
                    .ensureWorkspace(asWorkspaceId(cwd), { refreshConfig: false })
                    .catch(() => null);
                if (!runtime) return conversation;
                const sessions = await runtime.listSessions().catch(() => undefined);
                // A read failure is not evidence that the route is stale.
                if (!sessions) return conversation;
                const session = sessions.find(
                    (entry) => entry.id === asSessionId(conversation.sessionId),
                );
                if (session) {
                    const sessionId = asSessionId(conversation.sessionId);
                    const [name, activityAt] = await Promise.all([
                        runtime.getSessionName(sessionId).catch(() => undefined),
                        runtime.getSessionActivityAt(sessionId).catch(() => undefined),
                    ]);
                    return {
                        ...conversation,
                        ...(name !== undefined ? { name } : {}),
                        updatedAt: new Date(activityAt ?? session.createdAt).toISOString(),
                    };
                }
                await server.removeConversationRoute?.(cwd, conversation.sessionId);
                return null;
            }),
        );
        return {
            conversations: checked.filter(
                (conversation): conversation is NonNullable<typeof conversation> =>
                    conversation !== null,
            ),
        } satisfies ChannelsListConversationsResult;
    });

    registerMethod(
        "channelsCreate",
        false,
        async ({ server, params }) => {
            const channels = requireChannels(server);
            try {
                return channels.create(
                    params.name,
                    params.channelId,
                ) satisfies ChannelsCreateResult;
            } catch (e) {
                // Unknown type / duplicate id / bad id are all caller errors.
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    e instanceof Error ? e.message : String(e),
                );
            }
        },
        { command: true },
    );

    registerMethod(
        "channelsBind",
        false,
        async ({ server, params }) => {
            const channels = requireChannels(server);
            const channelId = params.channelId;
            try {
                return (await channels.bind(
                    channelId,
                    params.force,
                    params.creds,
                )) satisfies ChannelsBindResult;
            } catch (e) {
                if (e instanceof WechatSdkMissingError) {
                    throw new RpcHandlerError(ErrorCodes.WechatSdkMissing, e.message);
                }
                if (e instanceof WecomSdkMissingError) {
                    throw new RpcHandlerError(ErrorCodes.WecomSdkMissing, e.message);
                }
                // Unknown / not-running are caller mistakes, not server faults;
                // normalizeError would otherwise flatten them to `internal`.
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    e instanceof Error ? e.message : String(e),
                );
            }
        },
        { command: true },
    );

    registerMethod(
        "channelsSubmitVerifyCode",
        false,
        async ({ server, params }) => {
            const channels = requireChannels(server);
            return {
                accepted: channels.submitVerifyCode(params.requestId, params.code),
            } satisfies ChannelsSubmitVerifyCodeResult;
        },
        { command: true },
    );

    registerMethod(
        "channelsUnbind",
        false,
        async ({ server, params }) => {
            const channels = requireChannels(server);
            const channelId = params.channelId;
            try {
                await channels.unbind(channelId);
            } catch (e) {
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    e instanceof Error ? e.message : String(e),
                );
            }
            return { channelId } satisfies ChannelsUnbindResult;
        },
        { command: true },
    );

    registerMethod(
        "channelsRetry",
        false,
        async ({ server, params }) => {
            const channels = requireChannels(server);
            const channelId = params.channelId;
            try {
                return await channels.retry(channelId);
            } catch (e) {
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    e instanceof Error ? e.message : String(e),
                );
            }
        },
        { command: true },
    );
}
