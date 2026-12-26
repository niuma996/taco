import type {
    ChannelBindState,
    ChannelBindStatus,
    ChannelExtensionCapabilities,
    ChannelExtensionConfigStore,
    ChannelExtensionHandle,
    ChannelExtensionInboundMessage,
    ChannelExtensionIngress,
    ChannelExtensionLogger,
    ChannelExtensionManifest,
    ChannelExtensionMediaRef,
    ChannelExtensionRouteResolver,
    ChannelOutboundFile,
    ChannelSendFileResult,
    ChannelSendOutboundResult,
} from "@taco-ai/extension-api";

export type {
    ChannelBindState,
    ChannelBindStatus,
    ChannelExtensionCapabilities as ChannelCapabilities,
    ChannelExtensionHandle as ChannelHandle,
    ChannelExtensionInboundMessage as ChannelInboundMessage,
    ChannelExtensionIngress as ChannelIngress,
    ChannelExtensionLogger as Logger,
    ChannelExtensionMediaRef as ChannelMediaRef,
    ChannelExtensionRouteResolver as ChannelRouteResolver,
    ChannelOutboundFile as OutboundFile,
    ChannelSendFileResult as SendFileResult,
    ChannelSendOutboundResult as SendOutboundResult,
};

/** Companion persistence store beside the channel's main config file. */
export interface ChannelAuxStore {
    read(): unknown;
    write(value: unknown): Promise<void>;
    clear(): Promise<void>;
}

/** Channel config store extended with optional sidecar-managed companion files. */
export interface ChannelConfigStore extends ChannelExtensionConfigStore {
    aux?(name: string): ChannelAuxStore;
}

/** Shared ChannelConfigStore key where channels persist account credentials. */
export const CREDENTIALS_KEY = "credentials";

export interface ChannelSdkSpec {
    readonly name: string;
    readonly version: string;
}

export interface ChannelManifest extends ChannelExtensionManifest {
    readonly optionalSdk?: ChannelSdkSpec;
}

export interface Channel {
    readonly manifest: ChannelManifest;
    start(ctx: ChannelContext): Promise<ChannelExtensionHandle>;
}

/** Sidecar capabilities handed to a Channel at start. channelId injected by ChannelRegistry; channels must not self-report. */
export interface ChannelContext {
    readonly channelId: string;
    readonly ingress: ChannelExtensionIngress;
    readonly config: ChannelConfigStore;
    readonly logger: ChannelExtensionLogger;
}

/** Structural subset of ChannelBindBroker consumed by built-in channel implementations. */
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
