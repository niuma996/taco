/**
 * Ambient group-turn router.
 *
 * An unmentioned group message used to wake every member with a full main-model
 * call (N × system prompt + memory + tools, even when N-1 end in groupNoReply).
 * This module decides — with one cheap lite-model call over the member roster
 * and recent messages — which 0–2 members should actually answer.
 *
 * Failure posture is deliberately soft: no lite model configured, a provider
 * error, or an unparseable answer all return `undefined`, and the coordinator
 * falls back to waking everyone. Routing is a cost optimization, never a
 * correctness dependency.
 */

import type { BotGroupMessage, BotGroupProfile, BotProfile } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { type LiteScenario, resolveLiteModel } from "../runtime/models/liteModel.ts";
import type { Api, Model, MutableModels, TextContent } from "../runtime/pi/types.ts";

const log = createLogger("bots:ambientRouter");

export interface AmbientRouteInput {
    readonly group: BotGroupProfile;
    readonly members: readonly BotProfile[];
    readonly recentMessages: readonly BotGroupMessage[];
}

const MAX_PICKS = 2;
const MESSAGE_SNIPPET_CHARS = 300;
const MESSAGE_BUDGET_CHARS = 2400;

function buildRouterPrompt(input: AmbientRouteInput): { system: string; user: string } {
    const roster = input.members
        .map((m) => `- @${m.handle}: ${m.name} — ${m.description.trim() || "(no description)"}`)
        .join("\n");
    let budget = MESSAGE_BUDGET_CHARS;
    const recent = [...input.recentMessages]
        .reverse()
        .map((m) => {
            const who =
                m.sender.kind === "bot"
                    ? `@${m.sender.handle ?? m.sender.name}`
                    : m.sender.kind === "system"
                      ? "system"
                      : "user";
            return { who, text: m.content.slice(0, MESSAGE_SNIPPET_CHARS) };
        })
        .filter((m) => {
            const cost = m.who.length + m.text.length + 4;
            if (budget < cost) return false;
            budget -= cost;
            return true;
        })
        .reverse()
        .map((m) => `${m.who}: ${m.text}`)
        .join("\n");
    const system =
        "You are a group-chat attention router. Given the group, its members (with @handles), " +
        "and the recent messages, decide which members should respond to the latest message. " +
        'Reply with a strict JSON object only: {"respond": ["handle", ...]} — at most 2 handles, ' +
        "an empty array when no member has anything valuable to add. No prose, no markdown fences.";
    const user = [
        `group: ${input.group.name} (${input.group.description.trim() || "no description"})`,
        "",
        "members:",
        roster,
        "",
        "recent messages:",
        recent,
    ].join("\n");
    return { system, user };
}

/** Parse the router model's reply into at most {@link MAX_PICKS} member ids. */
export function parseRouterPicks(
    rawText: string,
    members: readonly BotProfile[],
): readonly string[] {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(match[0]);
    } catch {
        return [];
    }
    if (!parsed || typeof parsed !== "object") return [];
    const handles = (parsed as { respond?: unknown }).respond;
    if (!Array.isArray(handles)) return [];
    const byHandle = new Map(members.map((m) => [m.handle, m.id]));
    const picks: string[] = [];
    for (const h of handles) {
        if (typeof h !== "string" || picks.length >= MAX_PICKS) continue;
        const id = byHandle.get(h.replace(/^@/, ""));
        if (id && !picks.includes(id)) picks.push(id);
    }
    return picks;
}

/**
 * Pick the members worth waking for one ambient turn. Returns `undefined` when
 * the lite model is unavailable or the call fails — the caller then wakes all
 * members (the pre-router behavior).
 */
export async function routeAmbientMembersWithLiteModel(
    models: MutableModels,
    input: AmbientRouteInput,
): Promise<readonly string[] | undefined> {
    const lite: Model<Api> | undefined = resolveLiteModel(models, "ambient" as LiteScenario);
    if (!lite) return undefined;
    const { system, user } = buildRouterPrompt(input);
    try {
        const res = await models.completeSimple(lite, {
            systemPrompt: system,
            messages: [{ role: "user", content: user, timestamp: Date.now() }],
        });
        if (res.stopReason === "error" || res.stopReason === "aborted") {
            log.warn("ambient router call failed", { stopReason: res.stopReason });
            return undefined;
        }
        const text = res.content
            .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text ?? "")
            .join("")
            .trim();
        if (!text) return undefined;
        return parseRouterPicks(text, input.members);
    } catch (err) {
        log.warn("ambient router call failed", { error: String(err) });
        return undefined;
    }
}
