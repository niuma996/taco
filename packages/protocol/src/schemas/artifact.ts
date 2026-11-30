import { Type } from "typebox";
import { sessionIdSchema, workspaceIdSchema } from "./fields.js";

const identity = {
    workspace: workspaceIdSchema,
    sessionId: sessionIdSchema,
    artifactId: Type.String({ pattern: "^[a-f0-9]{64}$" }),
};
export const artifactInspectSchema = Type.Object(identity, { additionalProperties: false });
export const artifactReadSchema = Type.Object(
    { ...identity, offset: Type.Integer({ minimum: 0, maximum: 64 * 1024 * 1024 }) },
    { additionalProperties: false },
);
