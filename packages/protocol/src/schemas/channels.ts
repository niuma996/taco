/**
 * channels.* and imPolicy.* RPC param schemas — the IM surface.
 *
 * These schemas are the single definition of the request shape: the exported
 * `*Params` types are derived from them. The handlers keep the semantic
 * checks (store validation, the chat-override routing rules) a shape cannot
 * express.
 */
import { Type } from "typebox";
import { noParamsSchema } from "./workspace.js";

const channelId = Type.String({ minLength: 1 });

export const channelsListSchema = noParamsSchema;

export const channelsSetArtifactDeliverySchema = Type.Object({
    channelId,
    enabled: Type.Boolean(),
});

export const channelsListConversationsSchema = Type.Object({ channelId: Type.Optional(channelId) });

export const channelsCreateSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    channelId: Type.Optional(Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9-]*$" })),
});

/**
 * Optional credential payload carried by `channels.bind` for channels whose
 * bind mode is `"credentials"`. Keys follow the channel type's `credentialsSchema`.
 */
export const channelsBindCredsSchema = Type.Record(Type.String(), Type.String());

export const channelsBindSchema = Type.Object({
    channelId,
    force: Type.Optional(Type.Boolean()),
    creds: Type.Optional(channelsBindCredsSchema),
});

export const channelsSubmitVerifyCodeSchema = Type.Object({
    requestId: Type.String({ minLength: 1 }),
    code: Type.String({ minLength: 1 }),
});

export const channelsUnbindSchema = Type.Object({ channelId });

export const channelsRetrySchema = Type.Object({ channelId });
export const channelsInstallSdkSchema = Type.Object({ channelId });

const toolVerdict = Type.Union([Type.Literal("deny"), Type.Literal("allow")]);
const fsToolsVerdict = Type.Union([
    Type.Literal("deny"),
    Type.Literal("read-only"),
    Type.Literal("allow"),
]);

/** One layer's tool grants. `null` clears the field at this layer. */
const toolsPatch = Type.Object({
    fsTools: Type.Optional(Type.Union([fsToolsVerdict, Type.Null()])),
    shell: Type.Optional(Type.Union([toolVerdict, Type.Null()])),
});

/** One layer's command grants. Rule lists are appended, not replaced. */
const commandsPatch = Type.Object({
    mode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("ask"), Type.Null()])),
    allow: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
    deny: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
});

/** Where a channel's tools actually run. */
const executionDir = Type.Object({
    mode: Type.Union([Type.Literal("shared"), Type.Literal("per-chat"), Type.Literal("custom")]),
    path: Type.Optional(Type.String()),
});

const sandboxPatch = Type.Object({
    network: Type.Optional(Type.Union([Type.Literal("allow"), Type.Literal("deny"), Type.Null()])),
    requireSandbox: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
});

/**
 * Shared by channel-default and chat-override writes. `null` clears a field
 * so the parent layer decides; omission leaves it untouched. Keep nullable
 * branches distinct from optional fields throughout the nested patches.
 */
const policyPatch = Type.Object({
    tools: Type.Optional(toolsPatch),
    commands: Type.Optional(commandsPatch),
    executionDir: Type.Optional(Type.Union([executionDir, Type.Null()])),
    memory: Type.Optional(
        Type.Object({
            inheritManagedGlobal: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
        }),
    ),
    sandbox: Type.Optional(Type.Union([sandboxPatch, Type.Null()])),
});

export const imPolicyGetSchema = Type.Object({
    channelId,
    peerId: Type.Optional(Type.String({ minLength: 1 })),
    chatId: Type.Optional(Type.String({ minLength: 1 })),
});

export const imPolicySetChannelDefaultSchema = Type.Object({
    channelId,
    patch: policyPatch,
});

export const imPolicySetChatOverrideSchema = Type.Object({
    channelId,
    peerId: Type.String({ minLength: 1 }),
    chatId: Type.String({ minLength: 1 }),
    patch: policyPatch,
});

/**
 * Clear by the full route triple (peerId + chatId) or by the raw sha256
 * chatKey when the conversation is no longer routed. Supplying both routes or
 * neither is ambiguous and is rejected by the handler.
 */
export const imPolicyClearChatOverrideSchema = Type.Object({
    channelId,
    peerId: Type.Optional(Type.String({ minLength: 1 })),
    chatId: Type.Optional(Type.String({ minLength: 1 })),
    // The sha256 chats-map key, used when the conversation is no longer routed.
    chatKey: Type.Optional(Type.String({ minLength: 1, pattern: "^[a-f0-9]{64}$" })),
});
