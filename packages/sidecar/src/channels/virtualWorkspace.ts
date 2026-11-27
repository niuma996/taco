import * as path from "node:path";
import { getBuiltinFileAccessToolNames } from "../tools/fileAccess.ts";

/** IM workspace disabled fs/proc tool names. Split into two groups so
 *  ImWorkspacePolicy can independently control file tools vs. shell.
 *
 *  The file group is every reserved built-in file tool. Extension file tools
 *  are resolved by the workspace that owns them, through that workspace's own
 *  declarations. */
export function getImFsToolNames(): readonly string[] {
    return getBuiltinFileAccessToolNames();
}
export const IM_SHELL_TOOL_NAME = "shell";
export function makeImSessionsRoot(tacoHome: string, channelId: string): string {
    return path.join(tacoHome, "sessions", "im", channelId);
}
