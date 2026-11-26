/**
 * glob tool — list paths matching a glob pattern (relative to cwd).
 * Applies the workspace search defaults and the selected root's .gitignore.
 * Results are truncated to MAX_RESULTS to avoid flooding context.
 */

import type { Static } from "typebox";
import { Type } from "typebox";
import type {
    AgentHarnessTool,
    Context,
    ExecutionToolContext,
    TextContent,
} from "../runtime/pi/types.ts";
import { getOrThrow } from "../runtime/pi/values.ts";
import { listSearchFiles } from "../workspace/workspaceSearch.ts";
import { statPathTarget } from "./pathTarget.ts";

export type GlobTool = AgentHarnessTool<ExecutionToolContext>;

const MAX_RESULTS = 500;

const globSchema = Type.Object({
    pattern: Type.String({ description: "Glob pattern, e.g. 'src/**/*.ts'." }),
    path: Type.Optional(
        Type.String({
            description:
                "Directory to search in (relative to cwd or absolute). Must be a directory. Defaults to cwd.",
        }),
    ),
});

export type GlobToolInput = Static<typeof globSchema>;

export function createGlobTool(): GlobTool {
    return {
        name: "glob",
        label: "glob",
        description:
            "List files matching a glob pattern. Respects .gitignore and excludes safe defaults (node_modules/.git/dist/build/.next). Returns up to 500 relative paths.",
        parameters: globSchema,
        executionMode: "parallel",
        taco: {
            promptSummary:
                "List files matching a glob (e.g. `src/**/*.ts`) — the tool for finding files by name or pattern; use `grep` to search *inside* files instead. Honours .gitignore. Returns up to 500 relative paths. Safe to parallelise with `grep` in the same turn.",
            mutates: false,
        },
        async execute(
            _toolCallId: string,
            params: GlobToolInput,
            _onUpdate: unknown,
            { env }: ExecutionToolContext,
            _invocation: unknown,
            piContext: Context,
        ): Promise<{ content: TextContent[]; details: { count: number; truncated: boolean } }> {
            // pi 0.85 carries cancellation on the Context rather than a
            // dedicated parameter.
            const signal = piContext.abortSignal;
            const resolved = getOrThrow(await env.absolutePath(params.path ?? ".", piContext));
            const target = await statPathTarget(resolved);
            if (target.kind === "file") {
                throw new Error(`glob path must be a directory: ${resolved}`);
            }
            const matches = await listSearchFiles(params.pattern, {
                root: target.root,
                readText: (path) => env.readTextFile(path, piContext),
            });

            if (signal?.aborted) throw new Error("Operation aborted");
            const truncated = matches.length > MAX_RESULTS;
            const shown = truncated ? matches.slice(0, MAX_RESULTS) : matches;
            const body =
                shown.length === 0
                    ? "(no matches)"
                    : shown.join("\n") +
                      (truncated ? `\n… (${matches.length - MAX_RESULTS} more)` : "");
            return {
                content: [{ type: "text", text: body }],
                details: { count: matches.length, truncated },
            };
        },
    };
}
