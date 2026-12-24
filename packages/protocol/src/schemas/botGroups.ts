/**
 * botGroups.* and botTemplates.* RPC param schemas — TypeBox validators.
 */
import { Type } from "typebox";
import { ATTACHMENT_MAX_COUNT } from "../attachmentLimits.js";
import { attachmentIdSchema } from "./attachment.js";
import { messageQuoteInputSchema } from "./session.js";
import { noParamsSchema } from "./workspace.js";

const botIdSchema = Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const groupIdSchema = Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const templateIdSchema = Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
const localeSchema = Type.Union([Type.Literal("zh"), Type.Literal("en")]);

export const botGroupsListSchema = noParamsSchema;

export const botGroupsGetSchema = Type.Object({
    groupId: groupIdSchema,
});

export const botGroupsCreateSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    avatar: Type.Optional(Type.String({ maxLength: 262_144 })),
    description: Type.Optional(Type.String()),
    memberBotIds: Type.Array(botIdSchema, { minItems: 1, maxItems: 64 }),
    relayLimit: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    allowExternalWrites: Type.Optional(Type.Boolean()),
});

export const botGroupsUpdateSchema = Type.Object({
    groupId: groupIdSchema,
    name: Type.Optional(Type.String({ minLength: 1 })),
    avatar: Type.Optional(Type.Union([Type.String({ maxLength: 262_144 }), Type.Null()])),
    description: Type.Optional(Type.String()),
    memberBotIds: Type.Optional(Type.Array(botIdSchema, { minItems: 1, maxItems: 64 })),
    relayLimit: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    autoRelayPaused: Type.Optional(Type.Boolean()),
    allowExternalWrites: Type.Optional(Type.Boolean()),
});

export const botGroupsDeleteSchema = Type.Object({
    groupId: groupIdSchema,
});

export const botGroupsHistorySchema = Type.Object({
    groupId: groupIdSchema,
    beforeMsgId: Type.Optional(Type.String({ minLength: 1 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

export const botGroupsSendSchema = Type.Object({
    groupId: groupIdSchema,
    text: Type.String(),
    attachments: Type.Optional(Type.Array(attachmentIdSchema, { maxItems: ATTACHMENT_MAX_COUNT })),
    quotes: Type.Optional(Type.Array(messageQuoteInputSchema, { maxItems: 10 })),
    uiLocale: Type.Optional(localeSchema),
});

export const botGroupsAbortSchema = Type.Object({
    groupId: groupIdSchema,
    botId: Type.Optional(botIdSchema),
});

export const botTemplatesListSchema = noParamsSchema;

export const botTemplatesSaveFromBotSchema = Type.Object({
    botId: botIdSchema,
    name: Type.Optional(Type.String({ minLength: 1 })),
    description: Type.Optional(Type.String()),
});

export const botTemplatesImportDirSchema = Type.Object({
    dirPath: Type.String({ minLength: 1 }),
    name: Type.Optional(Type.String({ minLength: 1 })),
});

export const botTemplatesDeleteSchema = Type.Object({
    templateId: templateIdSchema,
});
