/**
 * `artifact_staging` tag — context hook.
 *
 * Injects a hidden `<artifact_staging>` tag naming a local main session's
 * private artifact staging directory (under `$TACO_HOME/artifact-staging/`).
 * Writing deliverables here (such as interactive HTML exploration briefs) keeps
 * the user's repository clean and works even in read-only plan mode.
 */

import type { AgentMessage } from "../runtime/pi/types.ts";
import { appendUserTag } from "./appendUserTag.ts";
import { tagWrap } from "./builder.ts";

export function buildArtifactStagingContextHook(
    getStagingDir: () => string | undefined,
): (event: { messages: AgentMessage[] }) => { messages: AgentMessage[] } | undefined {
    return (event: { messages: AgentMessage[] }): { messages: AgentMessage[] } | undefined => {
        const dir = getStagingDir();
        if (!dir) return undefined;
        const body =
            `Session-private artifact staging directory (outside the workspace, safe to write even in plan mode without polluting git status): ${dir}\n` +
            "Use this directory for ephemeral deliverables such as interactive HTML walkthroughs or reports, then call `publishArtifact` with the file or directory path inside it.";
        appendUserTag(event.messages, tagWrap("artifact_staging", body));
        return { messages: event.messages };
    };
}
