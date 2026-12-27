/**
 * On-disk path layout and identifier validation for first-class bots.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { asSessionId, isValidBotId, type SessionId } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";

const BOT_HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isValidBotHandle(handle: string): boolean {
    return BOT_HANDLE_PATTERN.test(handle);
}

/** Normalize a candidate handle to lowercase; returns undefined if invalid. */
export function normalizeBotHandle(raw: string): string | undefined {
    const trimmed = raw.trim().toLowerCase();
    return isValidBotHandle(trimmed) ? trimmed : undefined;
}

/** Derive a safe lowercase ASCII slug from a display name, falling back to `"bot"`. */
export function deriveBotSlug(name: string): string {
    const ascii = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
    return ascii.length > 0 && isValidBotId(ascii) ? ascii : "bot";
}

function assertBotId(botId: string): void {
    if (!isValidBotId(botId)) {
        throw new Error(`invalid botId "${botId}"`);
    }
}

export function botsRoot(home: string = tacoHome()): string {
    return join(home, "bots");
}

export function botDir(botId: string, home: string = tacoHome()): string {
    assertBotId(botId);
    return join(botsRoot(home), botId);
}

export function botConfigPath(botId: string, home: string = tacoHome()): string {
    return join(botDir(botId, home), "bot.json");
}

export function botAgentsMdPath(botId: string, home: string = tacoHome()): string {
    return join(botDir(botId, home), "AGENTS.md");
}

export function botWorkspaceSubdir(botId: string, home: string = tacoHome()): string {
    return join(botDir(botId, home), "workspace");
}

export function botSessionsRoot(botId: string, home: string = tacoHome()): string {
    assertBotId(botId);
    return join(home, "sessions", "bots", botId);
}

export const IM_BRIDGE_SESSION_PREFIX = "im-bridge-";

/** True when a session ID belongs to an external IM-bridged conversation on a bot workspace. */
export function isImBridgeSessionId(sessionId: string): boolean {
    return sessionId.startsWith(IM_BRIDGE_SESSION_PREFIX);
}

/**
 * Deterministic session id for one directed peer-DM pair (`sender → target`).
 * Every sender gets its own session inside the target bot's workspace, so
 * concurrent senders never share context or collide on the harness lane.
 * The legacy per-bot `peerDmSessionId` profile field is superseded by this.
 */
export function peerDmPairSessionId(toBotId: string, fromBotId: string): SessionId {
    return asSessionId(`peer-${toBotId}-${fromBotId}`);
}

/**
 * Deterministic session id for an external caller (local workspace or IM
 * channel) messaging a bot. Intentionally scoped to `sourceWorkspace` rather
 * than individual caller sessions so one project/channel keeps a continuous
 * collaboration thread per bot. Keeps the `peer-` prefix so activity tracking
 * and bot DM tabs group it under Peer Tasks while avoiding bot-id collisions.
 */
export function externalCallerBotSessionId(toBotId: string, sourceWorkspace: string): SessionId {
    const hash = createHash("sha256").update(sourceWorkspace).digest("hex").slice(0, 16);
    return asSessionId(`peer-${toBotId}-caller-${hash}`);
}
