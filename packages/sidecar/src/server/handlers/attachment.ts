/**
 * attachment.* handler — stages a file for the next prompt.
 *
 * Staging is deliberately session-independent: a brand-new conversation has
 * no session yet when the user picks a file. The staged id is later committed
 * into a session by whichever prompt names it (see composePrompt).
 */

import { stageFromData, stageFromPath } from "../../attachments/attachmentStore.ts";
import { BOT_GROUP_CWD_PREFIX, parseBotGroupCwd } from "../../bots/botGroupPaths.ts";
import { BotGroupNotFoundError } from "../../bots/botGroupStore.ts";
import { registerMethod } from "../methodRegistry.ts";

export function registerAttachmentHandlers(): void {
    registerMethod(
        "attachmentStage",
        false,
        async ({ cwd, server, params }) => {
            if (cwd.startsWith(BOT_GROUP_CWD_PREFIX)) {
                const groupId = parseBotGroupCwd(cwd);
                if (!groupId || !server.botGroups) {
                    throw new BotGroupNotFoundError(cwd);
                }
                // Validates the group exists before accepting staged bytes under its namespace.
                server.botGroups.get(groupId);
            } else {
                await server.ensureWorkspace(cwd);
            }
            if ("path" in params) return await stageFromPath(cwd, params.path, params.name);
            return await stageFromData(cwd, params.name, params.data, params.mimeType);
        },
        { command: true },
    );
}
