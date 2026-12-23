/**
 * Pure helpers for resolving which bot and DM session to open when entering
 * bot mode. Content activity is strictly scoped to each bot's verified
 * `defaultDmSessionId` so `peer-*`, `im-bridge-*`, `sched*`, and group runs
 * never influence ordering.
 */

import { asWorkspaceId, type BotProfile, makeBotCwd, type SessionId } from "@taco-ai/protocol";
import type { WorkspaceState } from "./chat/workspaceReducer";
import type { TacoClient } from "./clients/tacoClient";

export type BotModeSelection =
    | { readonly bot: BotProfile; readonly existingDmSessionId: SessionId }
    | { readonly bot: BotProfile; readonly existingDmSessionId: undefined };

/**
 * Pick the bot with the most recent verified main-DM activity, falling back
 * deterministically to the current list order on ties or when no bot has main
 * DM activity.
 */
export function pickMostActiveBot(
    bots: readonly BotProfile[],
    dmActivityByBotId: Readonly<Record<string, number>>,
): BotModeSelection | null {
    if (bots.length === 0) return null;

    let best: { bot: BotProfile; sessionId: SessionId; activityAt: number } | null = null;
    for (const bot of bots) {
        if (!bot.defaultDmSessionId) continue;
        const activityAt = dmActivityByBotId[bot.id];
        if (typeof activityAt !== "number" || !Number.isFinite(activityAt)) continue;
        if (!best || activityAt > best.activityAt) {
            best = { bot, sessionId: bot.defaultDmSessionId, activityAt };
        }
    }

    if (best) {
        return { bot: best.bot, existingDmSessionId: best.sessionId };
    }
    const fallback = bots[0];
    return fallback ? { bot: fallback, existingDmSessionId: undefined } : null;
}

function parseSessionTimestamp(updatedAt: string | undefined, createdAt: string): number | null {
    const parsed = Date.parse(updatedAt ?? createdAt);
    return Number.isFinite(parsed) ? parsed : null;
}

export interface LegacyBotDmActivityResult {
    readonly activityByBotId: Record<string, number>;
    readonly attemptedCount: number;
    readonly failedCount: number;
}

/**
 * Fallback for older sidecars whose `bots.list` omits `dmActivityByBotId`.
 * Queries only bots that have `defaultDmSessionId`, reusing in-memory session
 * lists first and requesting `full: true` with bounded concurrency so heavy
 * `sched*` / `im-bridge-*` / `peer-*` histories cannot push the main DM off
 * the first page. Throws when every remote query fails.
 */
export async function fetchLegacyBotDmActivity(
    client: Pick<TacoClient, "sessionList">,
    bots: readonly BotProfile[],
    workspaces: Readonly<Record<string, WorkspaceState>>,
    isCurrent: () => boolean,
    concurrency = 4,
): Promise<LegacyBotDmActivityResult> {
    const activityByBotId: Record<string, number> = {};
    const toFetch: BotProfile[] = [];

    for (const bot of bots) {
        const dmSid = bot.defaultDmSessionId;
        if (!dmSid || bot.archived) continue;
        const botCwd = makeBotCwd(bot.id);
        const cached = workspaces[botCwd]?.sessions.find((session) => session.id === dmSid);
        if (cached) {
            const ts = parseSessionTimestamp(cached.updatedAt, cached.createdAt);
            if (ts !== null) activityByBotId[bot.id] = ts;
            continue;
        }
        toFetch.push(bot);
    }

    let attemptedCount = 0;
    let failedCount = 0;
    let nextIndex = 0;
    let firstError: unknown;
    const workerCount = Math.min(Math.max(1, concurrency), toFetch.length);

    const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < toFetch.length && isCurrent()) {
            const bot = toFetch[nextIndex++];
            if (!bot?.defaultDmSessionId) break;
            attemptedCount += 1;
            const botCwd = makeBotCwd(bot.id);
            try {
                const res = await client.sessionList({
                    workspace: asWorkspaceId(botCwd),
                    full: true,
                });
                if (!isCurrent()) return;
                const match = (res.sessions ?? []).find(
                    (entry) => entry.id === bot.defaultDmSessionId,
                );
                if (!match) continue;
                const ts = parseSessionTimestamp(match.updatedAt, match.createdAt);
                if (ts !== null) activityByBotId[bot.id] = ts;
            } catch (err) {
                failedCount += 1;
                if (firstError === undefined) firstError = err;
            }
        }
    });

    await Promise.all(workers);

    if (isCurrent() && attemptedCount > 0 && failedCount === attemptedCount) {
        throw firstError instanceof Error
            ? firstError
            : new Error(String(firstError ?? "Failed to load bot DM activity"));
    }

    return { activityByBotId, attemptedCount, failedCount };
}
