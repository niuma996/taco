import { resolve } from "node:path";
import {
    asWorkspaceId,
    BOT_CWD_PREFIX,
    IM_CWD_PREFIX,
    type ImRoute,
    parseBotCwd,
    parseImCwd,
    type WorkspaceId,
} from "@taco-ai/protocol";

type WorkspacePaths = {
    readonly key: WorkspaceId;
    /** Storage partition, preserved when the execution policy changes. */
    readonly sessionCwd: WorkspaceId;
    readonly executionCwd: WorkspaceId;
    /** Project root that owns shared configuration and memory. */
    readonly projectRoot: WorkspaceId;
};

export type WorkspaceScope = WorkspacePaths &
    (
        | { readonly kind: "local" }
        | { readonly kind: "im"; readonly route: Readonly<ImRoute> }
        | { readonly kind: "bot"; readonly botId: string }
    );

/** True when a workspace scope is virtual (`im://` or `bot://`) rather than a local directory. */
export function isVirtualScope(scope: WorkspaceScope): boolean {
    return scope.kind !== "local";
}

function isVirtualPrefix(value: string): boolean {
    return value.startsWith(IM_CWD_PREFIX) || value.startsWith(BOT_CWD_PREFIX);
}

/** Resolve filesystem paths while preserving the public routing key. Virtual keys require explicit storage. */
export function createWorkspaceScope(
    key: WorkspaceId,
    sessionCwd: string = key,
    executionCwd: string = sessionCwd,
    projectRoot: string = executionCwd,
): WorkspaceScope {
    const route = parseImCwd(key);
    if (key.startsWith(IM_CWD_PREFIX) && !route)
        throw new Error(`invalid IM workspace key: ${key}`);
    const bot = parseBotCwd(key);
    if (key.startsWith(BOT_CWD_PREFIX) && !bot)
        throw new Error(`invalid bot workspace key: ${key}`);
    if (
        isVirtualPrefix(sessionCwd) ||
        isVirtualPrefix(executionCwd) ||
        isVirtualPrefix(projectRoot)
    ) {
        throw new Error(
            "virtual workspace scope requires filesystem storage and execution directories",
        );
    }
    const paths = {
        key,
        sessionCwd: asWorkspaceId(resolve(sessionCwd)),
        executionCwd: asWorkspaceId(resolve(executionCwd)),
        projectRoot: asWorkspaceId(resolve(projectRoot)),
    };
    if (route) return { ...paths, kind: "im", route };
    if (bot) return { ...paths, kind: "bot", botId: bot.botId };
    return { ...paths, kind: "local" };
}
