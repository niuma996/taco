import { createHash } from "node:crypto";
import { join } from "node:path";
import { tacoHome } from "../config/tacoHome.ts";

/**
 * Deterministic private staging directory for a local main session's temporary
 * deliverable files (such as interactive HTML exploration reports) so they can
 * be written, edited, and published without polluting the user's workspace.
 */
export function sessionArtifactStagingDir(
    workspace: string,
    sessionId: string,
    home = tacoHome(),
): string {
    const scope = createHash("sha256")
        .update(JSON.stringify([workspace, sessionId]))
        .digest("hex")
        .slice(0, 32);
    return join(home, "artifact-staging", scope);
}
