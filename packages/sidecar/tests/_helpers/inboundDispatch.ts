/**
 * Test double for the production `submitInbound` of a channel context.
 *
 * It stages the message's media and dispatches the prompt, so a test can
 * assert on what the peer would receive. Routing, work-queue admission and
 * retries stay in the production path this stands in for.
 */
import { asSessionId, asWorkspaceId, createRpcRequest, RPC } from "@taco-ai/protocol";
import { stageMedia, withUndeliveredNote } from "../../src/channels/ingress.ts";
import type { ChannelInboundMessage } from "../../src/channels/types.ts";
import type { InboxBatch } from "../../src/inbox/inboxTypes.ts";
import type { ServerRpcSurface } from "../../src/runtime/serverRpcSurface.ts";

export interface InboundDispatch {
    /** Every delivery this double performed, in dispatch order. */
    readonly delivered: {
        message: ChannelInboundMessage;
        target: { workspace: string; sessionId: string };
        batch: InboxBatch;
    }[];
    submit(
        message: ChannelInboundMessage,
        target: { workspace: string; sessionId: string },
        batch: InboxBatch,
    ): Promise<{ sessionId: string; failed?: boolean }>;
}

export function stubInboundDispatch(hook: ServerRpcSurface): InboundDispatch {
    const delivered: InboundDispatch["delivered"] = [];
    const submit = async (
        message: ChannelInboundMessage,
        target: { workspace: string; sessionId: string },
        batch: InboxBatch,
    ): Promise<{ sessionId: string; failed?: boolean }> => {
        delivered.push({ message, target, batch });
        const staged = await stageMedia(message.media, target.workspace);
        const res = await hook.dispatchRpc?.(
            createRpcRequest(
                message.platformMessageId,
                RPC.sessionPrompt,
                {
                    workspace: asWorkspaceId(target.workspace),
                    sessionId: asSessionId(target.sessionId),
                    text: withUndeliveredNote(message.text, staged),
                    // Media travels as attachments only — the composer inlines
                    // an image when the model can see one.
                    ...(staged.ids ? { attachments: staged.ids } : {}),
                },
                message.platformMessageId,
            ),
        );
        return { sessionId: target.sessionId, failed: res?.ok === false };
    };
    return { delivered, submit };
}
