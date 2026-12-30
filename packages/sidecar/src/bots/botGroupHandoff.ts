/**
 * Pure validation and normalization helpers for structured bot group handoffs.
 *
 * Keeps `evaluateGroupHandoffRequest` (in-turn pre-flight gate invoked by
 * `groupHandoff`) and `normalizeTurnHandoffs` (post-turn sanitization) out of
 * `botGroupCoordinator.ts` so they remain easy to reason about and unit-test.
 */

import type { BotGroupHandoff, BotGroupProfile, BotProfile } from "@taco-ai/protocol";
import type { BotGroupHandoffEvaluation } from "../tags/botGroupContext.ts";
import type { GroupRelayGate } from "./botGroupRelayGate.ts";

export const MAX_HANDOFF_TARGETS_PER_TURN = 2;

type HandoffMember = Pick<BotProfile, "id" | "handle" | "name">;

export function evaluateGroupHandoffRequest(params: {
    readonly toHandles: readonly string[];
    readonly task: string;
    readonly selfBotId: string;
    readonly group: BotGroupProfile;
    readonly members: readonly HandoffMember[];
    readonly effectiveDepth: number;
    readonly scheduledEpoch: number;
    readonly relayGate: GroupRelayGate;
}): BotGroupHandoffEvaluation {
    const accepted: BotGroupHandoff[] = [];
    const rejected: Array<{ handle: string; reason: string }> = [];
    let primaryReason: string | undefined;

    for (const rawHandle of params.toHandles) {
        if (accepted.length >= MAX_HANDOFF_TARGETS_PER_TURN) break;
        const member = params.members.find(
            (m) => m.handle.toLowerCase() === rawHandle.toLowerCase(),
        );
        if (!member) {
            rejected.push({
                handle: `@${rawHandle}`,
                reason: "Unknown group member.",
            });
            continue;
        }
        if (member.id === params.selfBotId) {
            rejected.push({
                handle: `@${member.handle}`,
                reason: "Cannot hand off to yourself.",
            });
            continue;
        }
        if (accepted.some((h) => h.botId === member.id)) continue;
        const decision = params.relayGate.canHandoffTo({
            group: params.group,
            memberCount: params.members.length,
            targetBotId: member.id,
            effectiveDepth: params.effectiveDepth,
            scheduledEpoch: params.scheduledEpoch,
        });
        if (!decision.allowed) {
            primaryReason ??= decision.reason;
            rejected.push({ handle: `@${member.handle}`, reason: decision.reason });
            continue;
        }
        accepted.push({
            botId: member.id,
            handle: member.handle,
            name: member.name,
            task: params.task,
        });
    }

    if (accepted.length > 0) {
        return {
            accepted: true,
            handoffs: accepted,
            ...(rejected.length > 0 ? { rejected } : {}),
        };
    }
    return {
        accepted: false,
        handoffs: [],
        ...(rejected.length > 0 ? { rejected } : {}),
        reason: primaryReason ?? rejected[0]?.reason ?? "No valid handoff targets available.",
    };
}

export function normalizeTurnHandoffs(
    rawHandoffs: readonly BotGroupHandoff[] | undefined,
    members: readonly HandoffMember[],
    selfBotId: string,
): BotGroupHandoff[] {
    const out: BotGroupHandoff[] = [];
    for (const raw of rawHandoffs ?? []) {
        if (out.length >= MAX_HANDOFF_TARGETS_PER_TURN) break;
        const task = raw.task.trim();
        if (!task) continue;
        const member = members.find(
            (m) => m.id === raw.botId || m.handle.toLowerCase() === raw.handle.toLowerCase(),
        );
        if (!member || member.id === selfBotId) continue;
        if (out.some((h) => h.botId === member.id)) continue;
        out.push({
            botId: member.id,
            handle: member.handle,
            name: member.name,
            task,
        });
    }
    return out;
}
