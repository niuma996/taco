import { Type } from "typebox";
import { workspaceIdSchema } from "./fields.js";

const gitWorkspaceSchema = Type.Object(
    { workspace: workspaceIdSchema },
    { additionalProperties: false },
);
export const gitInspectSchema = Type.Object(
    {
        workspace: workspaceIdSchema,
        /** Include per-file line counts; kept optional so status-only polls stay cheap. */
        includeStats: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
);
/** @alias */
export const gitInitSchema = gitWorkspaceSchema;
/** @alias */
export const worktreeListSchema = gitWorkspaceSchema;
export const worktreeCreateSchema = Type.Object(
    {
        workspace: workspaceIdSchema,
        name: Type.String({ minLength: 1, maxLength: 80 }),
        base: Type.Optional(Type.Union([Type.Literal("head"), Type.Literal("default")])),
    },
    { additionalProperties: false },
);
export const worktreeRemoveSchema = Type.Object(
    {
        workspace: workspaceIdSchema,
        path: Type.String({ minLength: 1 }),
        forgetMissing: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
);
export const worktreeCleanupSchema = Type.Object(
    {
        workspace: workspaceIdSchema,
        maxAgeDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
        maxCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
    },
    { additionalProperties: false },
);
