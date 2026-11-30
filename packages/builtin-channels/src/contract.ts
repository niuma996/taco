import type { ChannelBindMode, ChannelsBindCreds, ImRoute, ServerPush } from "@taco-ai/protocol";

/** Shared ChannelConfigStore key where channels persist account credentials. */
export const CREDENTIALS_KEY = "credentials";

export interface ChannelSdkSpec {
    readonly name: string;
    readonly version: string;
}

export interface ChannelCapabilities {
    /** Maximum platform text reply length (chars). */
    readonly maxMessageLength: number;
    readonly maxAttachmentBytes?: number;
    readonly requiresPersistentProcess?: boolean;
    readonly approvalButton?: boolean;
    /** True when the channel supports reconnecting with already-stored credentials. */
    readonly supportsRetry?: boolean;
}

export interface ChannelManifest {
    readonly name: string;
    readonly version: string;
    readonly capabilities: ChannelCapabilities;
    readonly description?: string;
    readonly bindMode?: ChannelBindMode;
    readonly credentialsSchema?: Record<string, unknown>;
    readonly optionalSdk?: ChannelSdkSpec;
}

export interface Channel {
    readonly manifest: ChannelManifest;
    start(ctx: ChannelContext): Promise<ChannelHandle>;
}

/** Sidecar capabilities handed to a Channel at start. channelId injected by ChannelRegistry; channels must not self-report. */
export interface ChannelContext {
    readonly channelId: string;
    readonly ingress: ChannelIngress;
    readonly config: ChannelConfigStore;
    readonly logger: Logger;
}

export interface ChannelIngress {
    /** Submit a message from the channel client. Internally routed via ConversationRouter + dispatchRpc.
     *  Returns sessionId; reply is reserved for P1 passive-reply, always undefined at P0. */
    submit(
        msg: ChannelInboundMessage,
    ): Promise<{ sessionId: string; reply?: ChannelOutboundMessage }>;
    /** Candidate members are deduplicated before a durable ingress freezes their batch. */
    submitBatch?(
        messages: readonly ChannelInboundMessage[],
    ): Promise<{ sessionId: string; batchId?: string; reply?: ChannelOutboundMessage }>;
    /** Persist an adapter's recoverable source before media download or batching. */
    prepare?(
        message: ChannelInboundMessage,
        source: { format: string; data: unknown },
        prepare: () => Promise<ChannelInboundMessage | undefined>,
    ): Promise<ChannelInboundMessage | undefined>;
    recoverPrepared?(
        format: string,
        prepare: (data: unknown) => Promise<ChannelInboundMessage | undefined>,
        ready: (message: ChannelInboundMessage) => void,
    ): Promise<void>;
}

export interface ChannelConfigStore {
    get<T>(name: string): T | undefined;
    set<T>(name: string, value: T): Promise<void>;
    /** Opaque credential generation, stable across same-account token refresh. */
    getDeliveryBinding?(): string | undefined;
    /** Persist a generation for credentials written before binding tracking existed. */
    ensureDeliveryBinding?(): Promise<void>;
    /** Wipe the whole store — used by unbind to drop credentials and runtime state. */
    clear(): Promise<void>;
}

/**
 * What a platform said about one outbound message.
 *
 * `push` returns nothing, so a failed send is only a log line. The Work
 * deliverer needs to know which of these happened, because each one calls for
 * a different next step: retry later, wait for the channel, or give up.
 */
export type SendOutboundResult =
    /** The platform accepted the message. */
    | { readonly kind: "confirmed" }
    /** A failure retrying could fix: network, rate limit, timeout. */
    | { readonly kind: "retryable"; readonly code: string; readonly retryAfterMs?: number }
    /** Nothing is connected right now (not bound, reconnecting, stopped). */
    | { readonly kind: "unavailable"; readonly code: string }
    /** The platform refused for a reason that will not change: bad target, no permission. */
    | { readonly kind: "permanentFailure"; readonly code: string };

export interface OutboundFile {
    readonly data: Buffer;
    readonly fileName: string;
}

export type SendFileResult =
    | SendOutboundResult
    | { readonly kind: "unknown"; readonly code: string };

export interface ChannelHandle {
    push(frame: ServerPush): Promise<void>;
    /** Binding of the client's account, including while disconnected or reconnecting. */
    getDeliveryBinding?(): string | undefined;
    /** Send one already-chunked text to a peer and report what happened. */
    sendText?(route: ImRoute, text: string): Promise<SendOutboundResult>;
    /** A multi-step adapter rechecks authorization before publishing the uploaded file. */
    sendFile?(
        route: ImRoute,
        file: OutboundFile,
        authorized: () => boolean,
    ): Promise<SendFileResult>;
    close(): Promise<void>;
    /** Runs the platform's interactive bind flow or persists credentials and reconnects. */
    login?(force?: boolean, creds?: ChannelsBindCreds): Promise<void>;
    /** Invalidate interactive login immediately, without waiting for the send queue. */
    cancelBinding?(): void;
    /** Discards stored credentials and disconnects. Absent when unbindable. */
    logout?(): Promise<void>;
    /** Optional: reconnect using already-stored credentials without forcing re-entry. */
    retryWithStoredCreds?(): Promise<void>;
    /** Optional: returns platform user IDs currently routed through this channel. */
    listPeers?(): string[];
}

export type ChannelRouteResolver = (sessionId: string) => ImRoute | undefined;

export interface ChannelInboundMessage {
    readonly bindingId?: string;
    readonly platformMessageId: string;
    readonly platformTimestamp?: number;
    readonly channelId: string;
    readonly peerId: string;
    readonly chatId: string;
    readonly kind?: "text" | "event" | "media";
    readonly text: string;
    readonly event?: { type: string; payload: unknown };
    readonly media?: readonly ChannelMediaRef[];
    readonly replyTo?: string;
}

interface ChannelOutboundMessage {
    readonly text: string;
    readonly media?: readonly ChannelMediaRef[];
}

export interface ChannelMediaRef {
    /** Correlates a quoted file across durable batching and attachment staging. */
    readonly quoteKey?: string;
    readonly kind: "image" | "file" | "voice";
    readonly source:
        | { kind: "url"; value: string }
        | { kind: "fileId"; value: string }
        | { kind: "base64"; mimeType: string; data: string };
    readonly name?: string;
}

export interface Logger {
    debug(msg: string): void;
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    child(fields: Record<string, string | number>): Logger;
}

export type ChannelBindState =
    | "unbound"
    | "awaiting_scan"
    | "scanned"
    | "awaiting_verify_code"
    | "connecting"
    | "connected"
    | "expired"
    | "error";

export interface ChannelBindStatus {
    readonly channelId: string;
    readonly state: ChannelBindState;
    readonly qrUrl?: string;
    readonly requestId?: string;
    readonly retry?: boolean;
    readonly message?: string;
}

/** Structural subset of ChannelBindBroker consumed by channel implementations. */
export interface ChannelBindBrokerLike {
    status(channelId: string): ChannelBindStatus;
    setState(
        channelId: string,
        state: ChannelBindState,
        extra?: Omit<ChannelBindStatus, "channelId" | "state">,
    ): void;
    requestScan(channelId: string, qrUrl: string): void;
    requestVerifyCode(channelId: string, isRetry: boolean): Promise<string>;
    cancel(channelId: string, reason?: string): void;
}

export interface ChannelImQuote {
    kind: "text" | "voice" | "video" | "file" | "image";
    text?: string;
    name?: string;
    size?: number;
    mediaKey?: string;
}

/** Narrow host services needed to stage inbound quotes without importing sidecar internals. */
export interface ChannelQuoteHost {
    safeFileName(name: string): string;
    mimeTypeFromName(name: string): string;
    buildImQuotesTag(quotes: readonly ChannelImQuote[]): string;
}

/** Narrow host services injected by Sidecar into built-in channel implementations. */
export interface ChannelRuntimeHost extends ChannelQuoteHost {
    sidecarVersion(): string;
    loadSdk(name: string): Promise<unknown>;
}
