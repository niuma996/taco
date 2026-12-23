/**
 * subagentBudget tag — warns running subagent approaching turn/time budget so it delivers findings instead of opening new work (cap itself enforced by runtime aborting child).
 * Injected via appendUserTag at message tail, never system prompt (per-turn value in prompt would miss KV cache every turn).
 */

import type { ContextEvent, ContextResult } from "@taco-ai/extension-api";
import { appendUserTag } from "./appendUserTag.ts";
import { tagWrap } from "./builder.ts";

/**
 * The budget of one subagent run, read live by the reminder hook.
 *
 * Mutable on purpose: the runner owns the counters, and the hook reads them
 * through a thunk so a value captured at spawn time cannot go stale.
 */
export interface SubagentBudgetState {
    /**
     * Turns this run may still take. Undefined = the profile set no turn cap,
     * so there is no turn budget to warn about.
     */
    maxTurns?: number;
    /** Turns completed so far. Updated by the runner on every `turn_end`. */
    turnsUsed: number;
    /** Wall-clock start of this run, in epoch ms. */
    startedAt: number;
    /**
     * The run's wall-clock budget in ms. Undefined for a synchronous run,
     * which the parent's turn already bounds, and for a run with no timeout.
     */
    timeoutMs?: number;
}

/**
 * Turns left at which the reminder starts firing: 10% of the budget, and at
 * least 5. A large budget needs a larger absolute margin to matter, but a
 * small one must not warn on its first turn.
 */
const TURN_MARGIN_RATIO = 0.1;
const MIN_TURN_MARGIN = 5;

/**
 * Wall-clock left at which the reminder starts firing: 10% of the budget, and
 * at least two minutes. Two minutes is roughly one model round trip plus a
 * tool call — enough for the model to deliver a final answer.
 */
const TIME_MARGIN_RATIO = 0.1;
const MIN_TIME_MARGIN_MS = 2 * 60_000;

/**
 * Render the budget line, or undefined when the run is not near its limit.
 *
 * Only the dimensions that apply are rendered: a profile with no turn cap
 * gets no turn count, and a synchronous run gets no clock.
 */
export function renderBudgetReminder(budget: SubagentBudgetState, now: number): string | undefined {
    const lines: string[] = [];

    if (budget.maxTurns !== undefined && budget.maxTurns > 0) {
        const left = budget.maxTurns - budget.turnsUsed;
        const margin = Math.max(MIN_TURN_MARGIN, Math.ceil(budget.maxTurns * TURN_MARGIN_RATIO));
        if (left <= margin) {
            lines.push(`Turn ${budget.turnsUsed}/${budget.maxTurns} (${left} left).`);
        }
    }

    if (budget.timeoutMs !== undefined && budget.timeoutMs > 0) {
        const remainingMs = budget.startedAt + budget.timeoutMs - now;
        const margin = Math.max(MIN_TIME_MARGIN_MS, budget.timeoutMs * TIME_MARGIN_RATIO);
        if (remainingMs <= margin) {
            const elapsedMin = Math.floor((now - budget.startedAt) / 60_000);
            const leftMin = Math.max(0, Math.ceil(remainingMs / 60_000));
            lines.push(`Time: ${elapsedMin}m elapsed, ${leftMin}m left.`);
        }
    }

    if (lines.length === 0) return undefined;
    return [
        ...lines,
        "You are near the limit of this run. If the task is substantially complete, deliver your",
        "final answer now. Otherwise finish the most valuable remaining check and report what you",
        "have found — do not start new lines of investigation.",
    ].join("\n");
}

/**
 * buildSubagentBudgetContextHook — returns undefined (no mutation) when not near limit so steady state adds nothing.
 * Inside margin re-injects at most once per 3 turns (or once/minute for clock) rather than every tool-call round trip (repeating same paragraph each call wastes tokens without info).
 */
export function buildSubagentBudgetContextHook(
    getBudget: () => SubagentBudgetState | undefined,
): (event: ContextEvent) => ContextResult | undefined {
    let lastBudget: SubagentBudgetState | undefined;
    let lastKey: string | undefined;
    return (event: ContextEvent): ContextResult | undefined => {
        const budget = getBudget();
        if (!budget) {
            lastBudget = undefined;
            lastKey = undefined;
            return undefined;
        }
        // A resumed run shares the same hook; a new budget object starts a
        // fresh throttle window instead of inheriting the previous one.
        if (budget !== lastBudget) {
            lastBudget = budget;
            lastKey = undefined;
        }
        const now = Date.now();
        const body = renderBudgetReminder(budget, now);
        if (body === undefined) {
            lastKey = undefined;
            return undefined;
        }
        const remainingMin =
            budget.timeoutMs === undefined
                ? ""
                : String(
                      Math.max(0, Math.ceil((budget.startedAt + budget.timeoutMs - now) / 60_000)),
                  );
        const key = `${Math.floor(budget.turnsUsed / 3)}:${remainingMin}`;
        if (key === lastKey) return undefined;
        lastKey = key;
        appendUserTag(event.messages, tagWrap("subagent_budget", body), "system-event");
        return { messages: event.messages };
    };
}
