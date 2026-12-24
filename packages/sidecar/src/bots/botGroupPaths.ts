/**
 * On-disk path layout for bot groups under `$TACO_HOME/bot-groups/<groupId>/`.
 */

import { join } from "node:path";
import { asSessionId, isValidBotId, type SessionId } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { uuidv7 } from "../runtime/pi/values.ts";

/** Prefix identifying bot group member sessions so they are never confused with user DM sessions. */
const BOT_GROUP_SESSION_PREFIX = "bg-";

/** Create a new group-scoped session id for a bot member. */
export function makeBotGroupSessionId(): SessionId {
    return asSessionId(`${BOT_GROUP_SESSION_PREFIX}${uuidv7()}`);
}

/** True when a session id belongs to a bot group chat (even after removal or group deletion). */
export function isBotGroupSessionId(sessionId: string): boolean {
    return sessionId.startsWith(BOT_GROUP_SESSION_PREFIX);
}

function assertGroupId(groupId: string): void {
    if (!isValidBotId(groupId)) {
        throw new Error(`invalid groupId "${groupId}"`);
    }
}

export function botGroupsRoot(home: string = tacoHome()): string {
    return join(home, "bot-groups");
}

export function botGroupDir(groupId: string, home: string = tacoHome()): string {
    assertGroupId(groupId);
    return join(botGroupsRoot(home), groupId);
}

export function botGroupWorkspaceSubdir(groupId: string, home: string = tacoHome()): string {
    assertGroupId(groupId);
    return join(botGroupDir(groupId, home), "workspace");
}

export function botGroupConfigPath(groupId: string, home: string = tacoHome()): string {
    return join(botGroupDir(groupId, home), "group.json");
}

export function botGroupMessagesPath(groupId: string, home: string = tacoHome()): string {
    return join(botGroupDir(groupId, home), "messages.jsonl");
}

/** Prefix for virtual workspace keys used to stage attachments and route inbox batches for a bot group. */
export const BOT_GROUP_CWD_PREFIX = "botgroup://";

export function makeBotGroupCwd(groupId: string): string {
    assertGroupId(groupId);
    return `${BOT_GROUP_CWD_PREFIX}${groupId}`;
}

export function parseBotGroupCwd(cwd: string): string | undefined {
    if (!cwd.startsWith(BOT_GROUP_CWD_PREFIX)) return undefined;
    const groupId = cwd.slice(BOT_GROUP_CWD_PREFIX.length);
    return isValidBotId(groupId) ? groupId : undefined;
}

export function botGroupMembersPath(groupId: string, home: string = tacoHome()): string {
    return join(botGroupDir(groupId, home), "members.json");
}

export function botGroupAttachmentsDir(groupId: string, home: string = tacoHome()): string {
    return join(botGroupDir(groupId, home), "attachments");
}
