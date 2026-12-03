/**
 * Shared outbound reply routing and two-phase file delivery helpers for
 * built-in channels (WeChat, WeCom).
 *
 * Keeps channel-specific SDK adapters thin while preserving identical error
 * classification, chunking, and anti-duplicate semantics across platforms.
 */

import type { ImRoute, ServerPush } from "@taco-ai/protocol";
import type { ChannelRouteResolver, Logger, SendFileResult } from "../contract.ts";
import { chunkText, extractReplyText } from "./channelReply.ts";
import { classifySendError } from "./sendErrors.ts";

interface PushReplyFrameOptions {
    readonly frame: ServerPush;
    readonly maxMessageLength: number;
    readonly logger: Logger;
    readonly resolveRoute: ChannelRouteResolver;
    /** Optional readiness check; when false, logs a drop warning before routing. */
    readonly isReady?: () => boolean;
    readonly sendChunk: (route: ImRoute, chunk: string) => Promise<void>;
}

/**
 * Extracts visible assistant/notice text from a sidecar push frame, resolves
 * its IM route, and delivers chunked messages via `sendChunk`.
 */
export async function pushReplyFrame(opts: PushReplyFrameOptions): Promise<void> {
    const text = extractReplyText(opts.frame);
    if (!text) return;
    const sessionId = opts.frame.session;
    if (!sessionId) return;
    if (opts.isReady && !opts.isReady()) {
        opts.logger.child({ sid: sessionId }).warn("channel not connected, reply dropped");
        return;
    }
    const route = opts.resolveRoute(sessionId);
    if (!route) {
        opts.logger.child({ sid: sessionId }).warn("no peer for session, reply dropped");
        return;
    }
    for (const chunk of chunkText(text, opts.maxMessageLength)) {
        await opts.sendChunk(route, chunk);
    }
}

interface TwoPhaseFileOptions<TUploaded> {
    /** Human-readable channel name for warning logs (e.g. "WeChat", "WeCom"). */
    readonly label: string;
    readonly logger: Logger;
    readonly authorized: () => boolean;
    /** True if the active client or binding generation changed mid-upload. */
    readonly isBindingChanged: () => boolean;
    /** Upload the bytes; a retryable failure stays retryable. */
    readonly upload: () => Promise<TUploaded>;
    /**
     * Dispatch the uploaded media; a retryable failure is promoted to `unknown`
     * so ArtifactDeliverer does not duplicate-send.
     */
    readonly deliver: (uploaded: TUploaded) => Promise<void>;
}

/**
 * Runs a two-phase attachment send (`upload` -> post-upload guards -> `deliver`).
 *
 * Callers perform fast pre-upload checks (connection state, SDK capability,
 * initial `authorized()`, platform preflight) before invoking this helper.
 */
export async function sendTwoPhaseFile<TUploaded>(
    opts: TwoPhaseFileOptions<TUploaded>,
): Promise<SendFileResult> {
    let uploaded: TUploaded;
    try {
        uploaded = await opts.upload();
    } catch (error) {
        const result = classifySendError(error);
        opts.logger.warn(`${opts.label} attachment upload failed: ${result.code}`);
        return result;
    }
    if (opts.isBindingChanged()) {
        return { kind: "permanentFailure", code: "binding_changed" };
    }
    if (!opts.authorized()) {
        return { kind: "permanentFailure", code: "revoked" };
    }
    try {
        await opts.deliver(uploaded);
        return { kind: "confirmed" };
    } catch (error) {
        const classified = classifySendError(error);
        const result: SendFileResult =
            classified.kind === "retryable"
                ? { kind: "unknown", code: classified.code }
                : classified;
        opts.logger.warn(`${opts.label} attachment send failed: ${result.code} (${result.kind})`);
        return result;
    }
}
