import { type Static, Type } from "typebox";
import { artifactExecution } from "../artifacts/artifactOrigin.ts";
import type { ArtifactStore } from "../artifacts/artifactStore.ts";
import type { TacoTool } from "./index.ts";

const schema = Type.Object(
    {
        path: Type.String({
            minLength: 1,
            description: "The file or directory to deliver, relative to the workspace.",
        }),
        kind: Type.Union([Type.Literal("file"), Type.Literal("directory")]),
        title: Type.Optional(Type.String({ maxLength: 255 })),
    },
    { additionalProperties: false },
);
type Input = Static<typeof schema>;

export function createPublishArtifactTool(store: ArtifactStore): TacoTool {
    return {
        name: "publishArtifact",
        label: "publishArtifact",
        description:
            "Declare one final file or directory as a user-facing deliverable. Use only after it is complete; this snapshots it for desktop preview and, for an authorized IM request, channel delivery.",
        parameters: schema,
        executionMode: "sequential",
        replay: "safe",
        taco: {
            promptSummary: "Declare a completed file or directory as the final deliverable.",
            mutates: false,
        },
        async execute(_toolCallId, params: Input, _onUpdate, context, invocation, piContext) {
            if (context.sessionKind !== "main")
                throw new Error("Only the main session can publish artifacts.");
            if (context.fsToolsDenied || context.fsToolsMode === "read-only")
                throw new Error("File tools are disabled for this conversation.");
            const origin = artifactExecution(
                context.workspace,
                context.sessionId,
                invocation.operationId,
            );
            const record = await store.publish({
                workspace: context.workspace,
                sessionId: context.sessionId,
                invocationId: invocation.invocationId,
                cwd: context.env.cwd,
                ...params,
                signal: piContext.abortSignal,
                ...(origin
                    ? {
                          outbound: {
                              root: origin.root,
                              target: origin.target,
                              allowed: () => !origin.revoked,
                          },
                      }
                    : {}),
            });
            const status = record.delivery
                ? " Channel delivery is tracked separately. Stopping the turn does not recall a queued attachment; do not claim the file was sent."
                : " Saved for local viewing only.";
            return {
                content: [
                    {
                        type: "text",
                        text: `Published ${record.artifact.kind}: ${record.artifact.name}.${status}`,
                    },
                ],
                details: { artifact: record.artifact },
            };
        },
    };
}
