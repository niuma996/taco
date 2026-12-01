import { ErrorCodes } from "@taco-ai/protocol";
import { DIRECTORY_ARTIFACT } from "../../artifacts/artifactStore.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";

export function registerArtifactHandlers(): void {
    registerMethod("artifactInspect", false, async ({ server, params }) => {
        const view = await server.artifacts?.inspect(
            params.workspace,
            params.sessionId,
            params.artifactId,
        );
        if (!view)
            throw new RpcHandlerError(ErrorCodes.NotFound, "Artifact is no longer available.");
        return view;
    });
    registerMethod("artifactRead", false, async ({ server, params }) => {
        const data = await server.artifacts?.read(
            params.workspace,
            params.sessionId,
            params.artifactId,
            params.offset,
        );
        if (data === DIRECTORY_ARTIFACT)
            throw new RpcHandlerError(
                ErrorCodes.InvalidParams,
                "artifact.read only supports files; use artifact.inspect for a directory.",
            );
        if (data === undefined)
            throw new RpcHandlerError(ErrorCodes.NotFound, "Artifact file is no longer available.");
        return { data };
    });
}
