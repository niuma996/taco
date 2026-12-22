/**
 * Trigger-origin governance context (`AsyncLocalStorage`) for bot turns and
 * bot-delegated local workspace executions.
 *
 * Interactive desktop DMs (`origin === "desktop-dm"`) keep normal approval UI.
 * Non-interactive triggers (`bot-group`, `scheduled-job`, `delegation`) resolve
 * against the governing bot's `unattendedPolicy` (`"read-only"` by default,
 * `"queue-approval"`, or `"allow-scoped"`).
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

const POLICY_RANK: Record<BotUnattendedPolicy, number> = {
    "read-only": 0,
    "queue-approval": 1,
    "allow-scoped": 2,
};

/**
 * Hard policy ceiling per trigger origin — the trust tier of the surface that
 * started the turn. A bot's configured `unattendedPolicy` may never exceed its
 * origin's ceiling, no matter how permissive the profile is:
 *
 * - `desktop-dm` is the owner's interactive session: the configured policy is
 *   irrelevant (`interactive`).
 * - `im-bridge` carries untrusted external text (prompt-injection source), so
 *   it is capped at `read-only`.
 * - `bot-group` / `bot-dm` carry peer-bot output (indirectly injectable), so
 *   they are capped at `queue-approval`.
 * - `scheduled-job` / `delegation` are host-initiated internal triggers; the
 *   configured policy governs unchanged.
 */
export function originPolicyCeiling(origin: BotTurnOrigin): BotUnattendedPolicy | "interactive" {
    switch (origin) {
        case "desktop-dm":
            return "interactive";
        case "im-bridge":
            return "read-only";
        case "bot-group":
        case "bot-dm":
            return "queue-approval";
        case "scheduled-job":
        case "delegation":
            return "allow-scoped";
    }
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
    },
): EffectiveBotGovernance {
    const configured: BotUnattendedPolicy =
        options?.unattendedPolicy ?? botProfile?.toolsPolicy.unattendedPolicy ?? "read-only";
    const ceiling = originPolicyCeiling(origin);
    const policy: BotUnattendedPolicy =
        ceiling === "interactive" || POLICY_RANK[configured] <= POLICY_RANK[ceiling]
            ? configured
            : ceiling;
    const mode: EffectiveUnattendedMode = origin !== "desktop-dm" ? policy : "interactive";
    return {
        origin,
        policy,
        mode,
        workTracked: options?.workTracked === true,
    };
}

/**
 * Resolve the effective governance mode for the current turn.
 *
 * Works identically on `bot://` runtimes (using `botProfile`) and on local
 * `WorkspaceRuntime`s executing a delegated bot task (using the context's
 * carried `unattendedPolicy`). The configured policy is clamped to the
 * origin's trust ceiling, so a permissive profile (e.g. Master's
 * `allow-scoped`) cannot unlock write/approval powers on an untrusted or
 * unattended surface.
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
    });
}
