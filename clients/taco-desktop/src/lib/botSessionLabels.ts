/**
 * Pure classification and human-readable labeling helpers for parallel bot
 * sessions (`defaultDm`, `bg-*`, `peer-*`, `im-bridge-*`, `sched*`).
 */

import type { BotGroupProfile, BotProfile, SessionListEntry } from "@taco-ai/protocol";

export type BotActivityTabKey = "direct" | "group" | "peer" | "im" | "scheduled";

export interface BotSessionDescriptor {
    readonly id: string;
    readonly tab: BotActivityTabKey;
    readonly label: string;
    readonly sublabel?: string;
    readonly groupId?: string;
    readonly sourceBotHandle?: string;
    readonly sourceKind?: "group" | "bot" | "workspace" | "peer" | "im" | "scheduled";
}

export function classifyBotSession(
    sessionId: string,
    knownGroupSessionIds?: ReadonlySet<string>,
): BotActivityTabKey {
    if (sessionId.startsWith("bg-") || knownGroupSessionIds?.has(sessionId)) return "group";
    if (sessionId.startsWith("peer-")) return "peer";
    if (sessionId.startsWith("im-bridge-")) return "im";
    if (sessionId.startsWith("sched")) return "scheduled";
    return "direct";
}

export function describeBotSession(params: {
    readonly entry: SessionListEntry;
    readonly botId: string;
    readonly bots: readonly BotProfile[];
    readonly groups: readonly BotGroupProfile[];
    readonly groupsSettled?: boolean;
    readonly fallbackGroupLabel?: string;
    readonly externalCallerLabel: string;
    readonly deletedGroupLabel: string;
}): BotSessionDescriptor {
    const {
        entry,
        botId,
        bots,
        groups,
        groupsSettled = true,
        fallbackGroupLabel,
        externalCallerLabel,
        deletedGroupLabel,
    } = params;
    const matchedGroup = groups.find((g) => g.memberSessionIds?.[botId] === entry.id);
    const tab = matchedGroup ? "group" : classifyBotSession(entry.id);
    const fallbackLabel = entry.name || entry.id.slice(0, 14);

    if (tab === "group") {
        if (matchedGroup) {
            return {
                id: entry.id,
                tab,
                label: matchedGroup.name,
                groupId: matchedGroup.id,
                sourceKind: "group",
            };
        }
        return {
            id: entry.id,
            tab,
            label:
                entry.name ||
                (!groupsSettled && fallbackGroupLabel ? fallbackGroupLabel : deletedGroupLabel),
            sourceKind: "group",
        };
    }

    if (tab === "peer") {
        const callerPrefix = `peer-${botId}-caller-`;
        if (entry.id.startsWith(callerPrefix)) {
            return {
                id: entry.id,
                tab,
                label: externalCallerLabel,
                ...(entry.name ? { sublabel: entry.name } : {}),
                sourceKind: "workspace",
            };
        }
        const pairPrefix = `peer-${botId}-`;
        if (entry.id.startsWith(pairPrefix)) {
            const senderId = entry.id.slice(pairPrefix.length);
            const sender = bots.find((b) => b.id === senderId);
            if (sender) {
                return {
                    id: entry.id,
                    tab,
                    label: `@${sender.handle}`,
                    ...(entry.name ? { sublabel: entry.name } : {}),
                    sourceBotHandle: sender.handle,
                    sourceKind: "bot",
                };
            }
        }
        return {
            id: entry.id,
            tab,
            label: fallbackLabel,
            sourceKind: "peer",
        };
    }

    if (tab === "im" || tab === "scheduled") {
        return {
            id: entry.id,
            tab,
            label: fallbackLabel,
            sourceKind: tab,
        };
    }

    return {
        id: entry.id,
        tab,
        label: fallbackLabel,
    };
}
