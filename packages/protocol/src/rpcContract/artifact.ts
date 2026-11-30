import type { ArtifactInspectResult, ArtifactReadResult } from "../artifact.js";
import { artifactInspectSchema, artifactReadSchema } from "../schemas/artifact.js";
import { domainContract, domainMethods, domainSchemas, row } from "./types.js";

const artifactRows = {
    artifactInspect: row<ArtifactInspectResult>()(
        "artifact.inspect",
        "workspace",
        artifactInspectSchema,
    ),
    artifactRead: row<ArtifactReadResult>()("artifact.read", "workspace", artifactReadSchema),
};
export const artifactMethods = domainMethods(artifactRows);
export const artifactContract = domainContract(artifactRows);
export const artifactSchemas = domainSchemas(artifactRows);
