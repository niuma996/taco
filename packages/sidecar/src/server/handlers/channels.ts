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
import { ChannelSdkMissingError } from "../../channels/channelFactory.ts";
import { installChannelSdk } from "../../channels/channelSdk.ts";
import { RpcHandlerError, registerServiceMethod } from "../methodRegistry.ts";

const channelsGuard = {
    serviceErrorCode: ErrorCodes.InvalidState,
    serviceLabel: "channels are not available on this server",
} as const;

/** Caller mistakes are `invalid_params`, not redacted `internal` errors. */
function callerError(e: unknown): never {
    throw new RpcHandlerError(ErrorCodes.InvalidParams, e instanceof Error ? e.message : String(e));
}

export function registerChannelsHandlers(): void {
    registerServiceMethod(
        "channelsSetArtifactDelivery",
        "channels",
        async ({ service, params }) => {
            try {
                return await service.setArtifactDelivery(params.channelId, params.enabled);
            } catch (error) {
                callerError(error);
            }
        },
        channelsGuard,
    );

    registerServiceMethod(
        "channelsInstallSdk",
        "channels",
        async ({ service, params }) => {
            const entry = service
                .list()
                .configured.find((channel) => channel.channelId === params.channelId);
            if (!entry) throw new RpcHandlerError(ErrorCodes.InvalidParams, "unknown channelId");
            await installChannelSdk(entry.name);
            return { requiresRestart: true };
        },
        { ...channelsGuard, command: true },
    );

    registerServiceMethod(
        "channelsList",
        "channels",
        ({ service }) => service.list() satisfies ChannelsListResult,
        channelsGuard,
    );

    registerServiceMethod(
        "channelsListConversations",
        "channels",
        async ({ service, server, params }) => {
            const channelId = params.channelId;
            const listed = service.listConversations(channelId).conversations;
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
        },
        channelsGuard,
    );

    registerServiceMethod(
        "channelsCreate",
        "channels",
        ({ service, params }) => {
            try {
                return service.create(params.name, params.channelId) satisfies ChannelsCreateResult;
            } catch (e) {
                // Unknown type / duplicate id / bad id are all caller errors.
                callerError(e);
            }
        },
        { ...channelsGuard, command: true },
    );

    registerServiceMethod(
        "channelsBind",
        "channels",
        async ({ service, params }) => {
            const channelId = params.channelId;
            try {
                return (await service.bind(
                    channelId,
                    params.force,
                    params.creds,
                )) satisfies ChannelsBindResult;
            } catch (e) {
                if (e instanceof ChannelSdkMissingError) {
                    throw new RpcHandlerError(ErrorCodes.ChannelSdkMissing, e.message, {
                        channel: e.channelName,
                        package: e.sdk.name,
                    });
                }
                // Unknown / not-running are caller mistakes, not server faults;
                // normalizeError would otherwise flatten them to `internal`.
                callerError(e);
            }
        },
        { ...channelsGuard, command: true },
    );

    registerServiceMethod(
        "channelsSubmitVerifyCode",
        "channels",
        ({ service, params }) =>
            ({
                accepted: service.submitVerifyCode(params.requestId, params.code),
            }) satisfies ChannelsSubmitVerifyCodeResult,
        { ...channelsGuard, command: true },
    );

    registerServiceMethod(
        "channelsUnbind",
        "channels",
        async ({ service, params }) => {
            const channelId = params.channelId;
            try {
                await service.unbind(channelId);
            } catch (e) {
                callerError(e);
            }
            return { channelId } satisfies ChannelsUnbindResult;
        },
        { ...channelsGuard, command: true },
    );

    registerServiceMethod(
        "channelsRetry",
        "channels",
        async ({ service, params }) => {
            try {
                return await service.retry(params.channelId);
            } catch (e) {
                callerError(e);
            }
        },
        { ...channelsGuard, command: true },
    );
}
