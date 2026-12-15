/**
 * WorkspaceMode — which conversation list the sidebar shows.
 *
 * "workspace" is the filesystem workspaces and their sessions; "im" is the
 * IM channel conversations; "bot" is the first-class bot & bot-group mode.
 */
import { BOT_CWD_PREFIX, IM_CWD_PREFIX } from "@taco-ai/protocol";

export type WorkspaceMode = "workspace" | "im" | "bot";

/** Map a workspace routing key to its owning conversation mode. */
export function modeForCwd(cwd: string): WorkspaceMode {
    if (cwd.startsWith(IM_CWD_PREFIX)) return "im";
    if (cwd.startsWith(BOT_CWD_PREFIX)) return "bot";
    return "workspace";
}
