/**
 * Read-only resolver for each bot's verified `defaultDmSessionId` content
 * activity timestamp (epoch ms). Uses live runtimes when already warm, and
 * reads `.taco-metadata-index` (falling back to a single-file JSONL scan) when
 * dormant so `bots.list` never instantiates idle `WorkspaceRuntime`s.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { BotProfile } from "@taco-ai/protocol";
import { makeBotCwd } from "@taco-ai/protocol";
import { harnessContext } from "../lib/harnessContext.ts";
import { createLogger } from "../lib/logger.ts";
import { NodeExecutionEnv } from "../runtime/pi/node.ts";
import { JsonlSessionRepo } from "../runtime/pi/values.ts";
import {
    loadSessionMetadataIndex,
    sessionMetadataIndexPath,
} from "../runtime/session/sessionMetadataIndex.ts";
import { readSessionMetadataFromDisk } from "../runtime/session/sessionMetadataReader.ts";
import type { WorkspaceRegistry } from "../server/workspaceRegistry.ts";
import { botDir, botSessionsRoot } from "./botPaths.ts";

const log = createLogger("bots:dmActivity");
const READ_CONCURRENCY = 6;

function finiteOrFallback(value: number | undefined, fallback: number): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return Number.isFinite(fallback) ? fallback : undefined;
}

async function resolveSingleBotDmActivity(
    bot: BotProfile,
    home: string,
    workspaces: WorkspaceRegistry,
): Promise<number | undefined> {
    const dmSid = bot.defaultDmSessionId;
    if (!dmSid || bot.archived) return undefined;

    const botCwd = makeBotCwd(bot.id);
    const live = workspaces.get(botCwd);
    if (live) {
        const sessions = await live.listSessions();
        const meta = sessions.find((entry) => entry.id === dmSid);
        if (!meta) return undefined;
        const activityAt = await live.getSessionActivityAt(dmSid).catch(() => undefined);
        return finiteOrFallback(activityAt, meta.createdAt);
    }

    const sessionsRoot = botSessionsRoot(bot.id, home);
    if (!existsSync(sessionsRoot)) return undefined;
    const sessionCwd = resolve(botDir(bot.id, home));
    const repo = new JsonlSessionRepo({
        fileSystem: new NodeExecutionEnv({ cwd: sessionCwd }),
        sessionsRoot,
    });
    let list = await repo.list({ cwd: sessionCwd }, harnessContext);
    if (list.length === 0) {
        list = await repo.list({}, harnessContext);
    }
    const meta = list.find((entry) => entry.id === dmSid);
    if (!meta) return undefined;

    const index = await loadSessionMetadataIndex(
        sessionMetadataIndexPath(sessionsRoot, sessionCwd),
    );
    const persisted = index.get(dmSid);
    if (persisted && persisted.modifiedAt === meta.modifiedAt) {
        return finiteOrFallback(persisted.activityAt, meta.createdAt);
    }

    const scanned = await readSessionMetadataFromDisk(meta.path);
    return finiteOrFallback(scanned.activityAt, meta.createdAt);
}

export async function resolveBotDmActivityById(
    bots: readonly BotProfile[],
    options: { readonly home: string; readonly workspaces: WorkspaceRegistry },
): Promise<Record<string, number>> {
    const candidates = bots.filter((bot) => !bot.archived && Boolean(bot.defaultDmSessionId));
    const result: Record<string, number> = {};
    if (candidates.length === 0) return result;

    let nextIndex = 0;
    const workerCount = Math.min(READ_CONCURRENCY, candidates.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < candidates.length) {
            const bot = candidates[nextIndex++];
            if (!bot) break;
            try {
                const activityAt = await resolveSingleBotDmActivity(
                    bot,
                    options.home,
                    options.workspaces,
                );
                if (activityAt !== undefined) result[bot.id] = activityAt;
            } catch (err) {
                log.warn(
                    `failed to read bot DM activity (${bot.id}): ${
                        err instanceof Error ? err.message : String(err)
                    }`,
                );
            }
        }
    });
    await Promise.all(workers);
    return result;
}
