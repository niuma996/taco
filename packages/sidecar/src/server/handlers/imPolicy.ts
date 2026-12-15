/**
 * imPolicy.* handlers — IM workspace policy admin surface.
 *
 * Reads via `imPolicy.get`, writes via three setters. All are process-level
 * (`ensureWorkspace=false`). Writes do NOT pass `{command:true}` — policy
 * merges are idempotent and the design-doc dedup window could otherwise
 * swallow a legitimate re-apply. Aligns with `settings.write`.
 */

import type { ImPolicyGetResult, ImPolicyWriteResult } from "@taco-ai/protocol";
import { ErrorCodes } from "@taco-ai/protocol";
import { RpcHandlerError, registerServiceMethod } from "../methodRegistry.ts";

const imPolicyGuard = {
    serviceErrorCode: ErrorCodes.InvalidState,
    serviceLabel: "imPolicy is not available on this server",
} as const;

/**
 * Translate a store validation error (thrown from `validatePartial` inside
 * `SidecarServer.setImChannelDefault / setImChatOverride`) into a coded
 * invalid_params response. Without this, normalizeError would flatten it to
 * `internal` and the desktop form would lose the field-level reason.
 */
function mapInvalidPatchError(e: unknown): never {
    throw new RpcHandlerError(ErrorCodes.InvalidParams, e instanceof Error ? e.message : String(e));
}

export function registerImPolicyHandlers(): void {
    registerServiceMethod(
        "imPolicyGet",
        "imPolicy",
        ({ service, params }): Promise<ImPolicyGetResult> => service.get(params),
        imPolicyGuard,
    );

    registerServiceMethod(
        "imPolicySetChannelDefault",
        "imPolicy",
        async ({ service, params }): Promise<ImPolicyWriteResult> => {
            const channelId = params.channelId;
            try {
                await service.setChannelDefault(channelId, params.patch);
            } catch (e) {
                mapInvalidPatchError(e);
            }
            return { channelId };
        },
        imPolicyGuard,
    );

    registerServiceMethod(
        "imPolicySetChatOverride",
        "imPolicy",
        async ({ service, params }): Promise<ImPolicyWriteResult> => {
            const channelId = params.channelId;
            const peerId = params.peerId;
            const chatId = params.chatId;
            try {
                await service.setChatOverride({ channelId, peerId, chatId }, params.patch);
            } catch (e) {
                mapInvalidPatchError(e);
            }
            return { channelId };
        },
        imPolicyGuard,
    );

    registerServiceMethod(
        "imPolicyClearChatOverride",
        "imPolicy",
        async ({ service, params }): Promise<ImPolicyWriteResult> => {
            const channelId = params.channelId;
            const hasTriple = !!(params.peerId && params.chatId);
            const hasKey = !!params.chatKey;
            if (hasTriple === hasKey) {
                throw new RpcHandlerError(
                    ErrorCodes.InvalidParams,
                    "provide either peerId+chatId (live conversation) or chatKey (orphan)",
                );
            }
            if (hasKey) {
                await service.clearChatOverride({ chatKey: params.chatKey as string }, channelId);
            } else {
                await service.clearChatOverride(
                    {
                        route: {
                            channelId,
                            peerId: params.peerId as string,
                            chatId: params.chatId as string,
                        },
                    },
                    channelId,
                );
            }
            return { channelId };
        },
        imPolicyGuard,
    );
}
