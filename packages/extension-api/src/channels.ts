import type { ChannelBindMode, ChannelsBindCreds, ImRoute, ServerPush } from "@taco-ai/protocol";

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

/**
 * Channel-scoped binding controller handed to a channel extension instance.
 * Every operation is bound to the instance's `channelId` so an extension
 * cannot inspect or mutate another channel's binding state.
 */
export interface ChannelBindController {
    status(): ChannelBindStatus;
    setState(state: ChannelBindState, extra?: Omit<ChannelBindStatus, "channelId" | "state">): void;
    requestScan(qrUrl: string): void;
    requestVerifyCode(isRetry: boolean): Promise<string>;
    cancel(reason?: string): void;
}

export interface ChannelExtensionCapabilities {
    /** Maximum platform text reply length in characters. */
    readonly maxMessageLength: number;
    readonly maxAttachmentBytes?: number;
    readonly requiresPersistentProcess?: boolean;
    readonly approvalButton?: boolean;
    /** True when the channel supports reconnecting with stored credentials (`channels.retry`). */
    readonly supportsRetry?: boolean;
}

export interface ChannelExtensionManifest {
    /** Unique channel type name (lowercase alphanumeric + hyphens, e.g. `"feishu"`). */
    readonly name: string;
    readonly version: string;
    readonly capabilities: ChannelExtensionCapabilities;
    readonly description?: string;
    /** Interactive bind flow kind. Defaults to `"qr"` when omitted. */
    readonly bindMode?: ChannelBindMode;
    /** JSON Schema (subset supported by `extensionConfigFields`) for `"credentials"` bind forms. */
    readonly credentialsSchema?: Record<string, unknown>;
}

export interface ChannelExtensionMediaRef {
    readonly quoteKey?: string;
    readonly kind: "image" | "file" | "voice";
    readonly source:
        | { kind: "url"; value: string }
        | { kind: "fileId"; value: string }
        | { kind: "base64"; mimeType: string; data: string };
    /**
     * The file name the platform knows it by.
     *
     * It is what the model reads, so `report.pdf` must not arrive as `file`.
     * Ingress adds an extension only when this name has none. A channel that
     * has no name may leave it out.
     */
    readonly name?: string;
}

export type ChannelChatType = "single" | "group";

export interface ChannelExtensionInboundMessage {
    readonly bindingId?: string;
    readonly platformMessageId: string;
    readonly platformTimestamp?: number;
    readonly channelId: string;
    readonly peerId: string;
    readonly chatId: string;
    /** Whether this message came from a 1:1 or group conversation, when known. */
    readonly chatType?: ChannelChatType;
    readonly kind?: "text" | "event" | "media";
    readonly text: string;
    readonly event?: { type: string; payload: unknown };
    readonly media?: readonly ChannelExtensionMediaRef[];
    readonly replyTo?: string;
}

export interface ChannelExtensionOutboundMessage {
    readonly text: string;
    readonly media?: readonly ChannelExtensionMediaRef[];
}

export interface ChannelExtensionIngress {
    submit(
        msg: ChannelExtensionInboundMessage,
    ): Promise<{ sessionId: string; reply?: ChannelExtensionOutboundMessage }>;
    submitBatch?(
        messages: readonly ChannelExtensionInboundMessage[],
    ): Promise<{ sessionId: string; batchId?: string; reply?: ChannelExtensionOutboundMessage }>;
    prepare?(
        message: ChannelExtensionInboundMessage,
        source: { format: string; data: unknown },
        prepare: () => Promise<ChannelExtensionInboundMessage | undefined>,
    ): Promise<ChannelExtensionInboundMessage | undefined>;
    recoverPrepared?(
        format: string,
        prepare: (data: unknown) => Promise<ChannelExtensionInboundMessage | undefined>,
        ready: (message: ChannelExtensionInboundMessage) => void,
    ): Promise<void>;
}

export interface ChannelExtensionConfigStore {
    get<T>(name: string): T | undefined;
    set<T>(name: string, value: T): Promise<void>;
    getDeliveryBinding?(): string | undefined;
    ensureDeliveryBinding?(): Promise<void>;
    clear(): Promise<void>;
}

/**
 * Channel-facing logger contract. The instance handed to a channel is already
 * scoped to its channelId, so channels must not prefix messages themselves.
 * Use `child({ sid })` to tag per-session lines — never pass `peerId` /
 * `chatId` as a field: they are platform user identifiers and logs are
 * persisted to disk.
 */
export interface ChannelExtensionLogger {
    debug(msg: string): void;
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    child(fields: Record<string, string | number>): ChannelExtensionLogger;
}

export type ChannelExtensionRouteResolver = (sessionId: string) => ImRoute | undefined;

export interface ChannelExtensionContext {
    readonly channelId: string;
    readonly ingress: ChannelExtensionIngress;
    readonly config: ChannelExtensionConfigStore;
    readonly logger: ChannelExtensionLogger;
    /** Channel-scoped binding controller for driving QR / verify-code / connection state. */
    readonly bind: ChannelBindController;
    /** Resolves `(channelId, peerId, chatId)` for a session when handling outbound push frames. */
    readonly resolveRoute: ChannelExtensionRouteResolver;
    /** Platform peer IDs currently routed through this channel instance. */
    readonly listPeers: () => string[];
    /** Shared config-store key where channel credentials should be persisted (`"credentials"`). */
    readonly credentialsKey: string;
}

export type ChannelSendOutboundResult =
    | { readonly kind: "confirmed" }
    | { readonly kind: "retryable"; readonly code: string; readonly retryAfterMs?: number }
    | { readonly kind: "unavailable"; readonly code: string }
    | { readonly kind: "permanentFailure"; readonly code: string };

export interface ChannelOutboundFile {
    readonly data: Buffer;
    readonly fileName: string;
}

export type ChannelSendFileResult =
    | ChannelSendOutboundResult
    | { readonly kind: "unknown"; readonly code: string };

export interface ChannelExtensionHandle {
    push(frame: ServerPush): Promise<void>;
    getDeliveryBinding?(): string | undefined;
    sendText?(route: ImRoute, text: string): Promise<ChannelSendOutboundResult>;
    sendFile?(
        route: ImRoute,
        file: ChannelOutboundFile,
        authorized: () => boolean,
    ): Promise<ChannelSendFileResult>;
    close(): Promise<void>;
    login?(force?: boolean, creds?: ChannelsBindCreds): Promise<void>;
    cancelBinding?(): void;
    logout?(): Promise<void>;
    retryWithStoredCreds?(): Promise<void>;
    listPeers?(): string[];
}

export interface ChannelExtension {
    readonly manifest: ChannelExtensionManifest;
    start(ctx: ChannelExtensionContext): Promise<ChannelExtensionHandle>;
}

/**
 * Definition passed to `api.registerChannelType(...)`.
 *
 * Extensions register a *channel type* (manifest + factory), not a running
 * instance. Sidecar's ChannelRegistry manages multi-instance creation,
 * lifecycle, credentials, IM workspace policies, and delivery guarantees.
 */
export interface ChannelTypeDefinition {
    readonly manifest: ChannelExtensionManifest;
    create(): ChannelExtension | Promise<ChannelExtension>;
}
