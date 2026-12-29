/**
 * session.* RPC param schemas — the lifecycle, read and turn envelopes.
 *
 * These schemas are the single definition of the request shape: the exported
 * `*Params` types are derived from them. The handlers keep the semantic
 * checks (session existence, cursor bounds, IM routing) a shape cannot
 * express.
 */
import { Type } from "typebox";
import { ATTACHMENT_MAX_COUNT } from "../attachmentLimits.js";
import type { InitializeParams } from "../frames.js";
import { THINKING_LEVELS } from "../messages.js";
import { attachmentIdSchema } from "./attachment.js";
import {
    imageInputsSchema,
    sessionIdSchema,
    toolCallIdSchema,
    workspaceIdSchema,
} from "./fields.js";
import { ephemeralMcpServersSchema } from "./mcp.js";

const workspace = workspaceIdSchema;

// Staged ids from attachment.stage, committed into the session on send. The
// schema bound turns an absurd array into a validation error before any id is
// looked up.
const attachmentIds = Type.Optional(
    Type.Array(attachmentIdSchema, { maxItems: ATTACHMENT_MAX_COUNT }),
);

const thinkingLevel = Type.Enum(THINKING_LEVELS);
const locale = Type.Union([Type.Literal("zh"), Type.Literal("en")]);

export const sessionListSchema = Type.Object({
    workspace: workspaceIdSchema,
    // Omitted or <= 0 means SESSION_LIST_DEFAULT_LIMIT; the server clamps to SESSION_LIST_MAX_LIMIT.
    limit: Type.Optional(Type.Number()),
    cursor: Type.Optional(Type.Object({ updatedAt: Type.String(), id: sessionIdSchema })),
    full: Type.Optional(Type.Boolean()),
    // Case-insensitive substring filter over the session title and id. Applied
    // before pagination, so the cursor and `total` describe the filtered set.
    query: Type.Optional(Type.String()),
});

export const sessionCreateSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: Type.Optional(sessionIdSchema),
    initialPrompt: Type.Optional(Type.String()),
    // May accompany an empty initialPrompt: image-only first turns are valid.
    initialImages: Type.Optional(imageInputsSchema),
    initialAttachments: attachmentIds,
    thinkingLevel: Type.Optional(thinkingLevel),
    // Sets the first reply-language hook for this new session; never persisted.
    uiLocale: Type.Optional(locale),
    // Authoritative IM route, written to jsonl metadata when the session is created.
    imRouting: Type.Optional(
        Type.Object({
            channelId: Type.String({ minLength: 1 }),
            peerId: Type.String({ minLength: 1 }),
            chatId: Type.String({ minLength: 1 }),
        }),
    ),
    // MCP servers owned by this session alone (the ACP bridge forwards the
    // IDE's `mcpServers` here). Mounted on attach; never written to config.
    ephemeralMcpServers: Type.Optional(ephemeralMcpServersSchema),
});

export const sessionForkSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
    entryId: Type.String({ minLength: 1 }),
    position: Type.Optional(Type.Union([Type.Literal("at"), Type.Literal("before")])),
    title: Type.Optional(Type.String()),
    uiLocale: Type.Optional(locale),
});

export const sessionAttachSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
    thinkingLevel: Type.Optional(thinkingLevel),
    ephemeralMcpServers: Type.Optional(ephemeralMcpServersSchema),
});

export const sessionDetachSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
});

export const sessionDeleteSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
});

export const sessionRenameSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
    name: Type.String(),
});

export const sessionHistorySchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
});

export const sessionEventsGetSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
    afterSeq: Type.Integer({ minimum: 0 }),
});

export const sessionSnapshotGetSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
});

export const sessionTasksGetSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
});

export const sessionTaskHistoryGetSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
    listId: Type.String({ minLength: 1 }),
});

export const sessionPlanStateGetSchema = Type.Object({
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
});

const sessionTarget = { workspace: workspaceIdSchema, sessionId: sessionIdSchema };

export const messageQuoteInputSchema = Type.Object({
    role: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("assistant")])),
    messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    text: Type.String({ minLength: 1 }),
});

const messageQuotes = Type.Optional(Type.Array(messageQuoteInputSchema, { maxItems: 10 }));

export const sessionPromptSchema = Type.Object({
    ...sessionTarget,
    text: Type.String(),
    images: Type.Optional(imageInputsSchema),
    attachments: attachmentIds,
    quotes: messageQuotes,
    // Transient per-turn language hook; also updates the live locale for later turns.
    uiLocale: Type.Optional(locale),
    // Only honored when this prompt attaches a new session. For an attached
    // session, callers must switch models with session.setModel instead.
    model: Type.Optional(Type.Object({ provider: Type.String(), id: Type.String() })),
});

export const sessionSteerSchema = Type.Object({
    ...sessionTarget,
    text: Type.String(),
    images: Type.Optional(imageInputsSchema),
    attachments: attachmentIds,
    quotes: messageQuotes,
    uiLocale: Type.Optional(locale),
});

/** @alias */
export const sessionFollowUpSchema = sessionSteerSchema;

export const sessionCancelQueuedSchema = Type.Object({
    ...sessionTarget,
    entryId: Type.String(),
});

export const sessionAbortSchema = Type.Object(sessionTarget);

export const sessionInterruptAndSendQueuedSchema = Type.Object({
    ...sessionTarget,
    entryIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
});

export const subagentAbortSchema = Type.Object({
    workspace: workspaceIdSchema,
    subSessionId: sessionIdSchema,
});

export const sessionSetModelSchema = Type.Object({
    ...sessionTarget,
    provider: Type.String(),
    modelId: Type.String(),
});

export const sessionSetThinkingLevelSchema = Type.Object({
    ...sessionTarget,
    level: thinkingLevel,
});

export const sessionCompactSchema = Type.Object({
    ...sessionTarget,
    customInstructions: Type.Optional(Type.String()),
});

export const sessionContextInfoSchema = Type.Object(sessionTarget);

export const sessionExitPlanSchema = Type.Object(sessionTarget);

export const sessionSubmitAnswersSchema = Type.Object({
    ...sessionTarget,
    toolCallId: toolCallIdSchema,
    answers: Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())])),
    toolName: Type.Optional(Type.String()),
    /** IM free-text answer mode: injects context without forcing a second askUser call. */
    freeText: Type.Optional(Type.Boolean()),
});

/**
 * Keep version negotiation in the handler: partial capabilities must reach
 * its `invalid_params` / `incompatible_protocol` paths. `Type.Unknown()`
 * accepts any input; `Type.Unsafe` pins only the static `InitializeParams`.
 */
export const initializeSchema = Type.Unsafe<InitializeParams>(Type.Unknown());

export const sessionListModelsSchema = Type.Object({
    workspace,
    provider: Type.Optional(Type.String({ minLength: 1 })),
});
