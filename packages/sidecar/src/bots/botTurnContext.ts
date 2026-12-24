/**
 * Trigger-origin governance context (`AsyncLocalStorage`) for bot turns and
 * bot-delegated local workspace executions.
 *
 * Interactive desktop DMs (`origin === "desktop-dm"`) keep normal approval UI.
 * Every other trigger (`bot-group`, `bot-dm`, `im-bridge`, `scheduled-job`,
 * `delegation`) resolves against the bot's own `unattendedPolicy` (`"read-only"`
 * by default, `"queue-approval"`, or `"allow-scoped"`). Only `queue-approval`
 * without a Work record still runs read-only in practice, because untracked
 * turns have no approval channel to wait on.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { BotProfile, BotUnattendedPolicy } from "@taco-ai/protocol";
import { currentBotGroupTurnContext } from "../tags/botGroupContext.ts";

type BotTurnOrigin =
    | "desktop-dm"
    | "bot-group"
    | "bot-dm"
    | "scheduled-job"
    | "delegation"
    | "im-bridge";

type EffectiveUnattendedMode = "interactive" | BotUnattendedPolicy;

export interface BotTurnGovernanceContext {
    readonly origin: BotTurnOrigin;
    readonly botId?: string;
    /** Explicit policy snapshot for delegated runs outside the bot's own runtime. */
    readonly unattendedPolicy?: BotUnattendedPolicy;
    /**
     * Subagent ceiling for delegated runs executed in a local workspace:
     * the delegated session must not regain `agent` powers the calling bot's
     * own policy denied. `undefined` = no delegated override.
     */
    readonly subagents?: "allow" | "deny";
    /** True when this execution is tracked by a Work record capable of waiting-approval projection. */
    readonly workTracked?: boolean;
    /**
     * True when the turn's input chain originates from an untrusted external
     * source (external IM or an untrusted relay). Such turns are clamped to
     * read-only unless a trusted group explicitly opted into external writes.
     */
    readonly externallyInfluenced?: boolean;
}

export interface EffectiveBotGovernance {
    readonly origin: BotTurnOrigin;
    readonly policy: BotUnattendedPolicy;
    readonly mode: EffectiveUnattendedMode;
    readonly workTracked: boolean;
}

const governanceStore = new AsyncLocalStorage<BotTurnGovernanceContext>();

/** Run `fn` under an explicit bot trigger-origin governance context. */
export function withBotTurnGovernance<T>(
    ctx: BotTurnGovernanceContext,
    fn: () => Promise<T>,
): Promise<T> {
    return governanceStore.run(ctx, fn);
}

/** Return the active trigger-origin context, if any. */
export function currentBotTurnGovernance(): BotTurnGovernanceContext | undefined {
    return governanceStore.getStore();
}

/**
 * Resolve governance for an explicit origin and optional bot profile without
 * requiring an active `AsyncLocalStorage` context.
 *
 * Used both by `resolveEffectiveBotGovernance` (live turn enforcement) and by
 * prompt wrappers such as `<im_bridge_inbound>` that are built before the
 * turn runs.
 */
export function resolveGovernanceForOrigin(
    origin: BotTurnOrigin,
    botProfile?: Pick<BotProfile, "toolsPolicy">,
    options?: {
        readonly workTracked?: boolean;
        readonly unattendedPolicy?: BotUnattendedPolicy;
        readonly externallyInfluenced?: boolean;
    },
): EffectiveBotGovernance {
    const configured: BotUnattendedPolicy =
        options?.unattendedPolicy ?? botProfile?.toolsPolicy.unattendedPolicy ?? "read-only";
    const policy: BotUnattendedPolicy =
        origin !== "desktop-dm" && options?.externallyInfluenced === true
            ? "read-only"
            : configured;
    const mode: EffectiveUnattendedMode = origin !== "desktop-dm" ? policy : "interactive";
    return {
        origin,
        policy,
        mode,
        workTracked: options?.workTracked === true,
    };
}

/**
 * resolveEffectiveBotGovernance — effective governance for turn, works on bot:// runtimes (botProfile) and local runtimes executing delegated bot tasks (context unattendedPolicy).
 * Resolves the bot's configured policy uniformly across non-desktop origins.
 */
export function resolveEffectiveBotGovernance(
    botProfile?: Pick<BotProfile, "toolsPolicy">,
): EffectiveBotGovernance {
    const explicit = governanceStore.getStore();
    const groupCtx = currentBotGroupTurnContext();
    const origin: BotTurnOrigin = explicit?.origin ?? (groupCtx ? "bot-group" : "desktop-dm");
    return resolveGovernanceForOrigin(origin, botProfile, {
        workTracked: explicit?.workTracked,
        unattendedPolicy: explicit?.unattendedPolicy,
        externallyInfluenced: explicit?.externallyInfluenced,
    });
}

/**
 * True when the active turn is driven by an untrusted external source: a
 * direct IM-bridge turn, or a turn/group message chain already marked
 * externally influenced. Outbound bot-to-bot relays consult this to propagate
 * provenance to downstream turns.
 */
export function isCurrentTurnExternallyInfluenced(): boolean {
    const governance = governanceStore.getStore();
    if (governance?.origin === "im-bridge") return true;
    if (governance?.externallyInfluenced === true) return true;
    return currentBotGroupTurnContext()?.externallyInfluenced === true;
}
