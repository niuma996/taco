import { ErrorCodes } from "@taco-ai/protocol";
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
        if (data === undefined)
            throw new RpcHandlerError(ErrorCodes.NotFound, "Artifact file is no longer available.");
        return { data };
    });
}
