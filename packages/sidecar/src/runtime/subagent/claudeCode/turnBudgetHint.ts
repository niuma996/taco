/**
 * Static turn-budget guidance appended to a Claude Code child's system prompt.
 *
 * Claude Code offers no mid-run system-context channel, so this text is fixed
 * for the whole run. It must stay a pure function of `maxTurns`: no clock,
 * counters, or random values, so identical caps yield byte-identical text
 * (stable prompt-cache prefix across resumes).
 *
 * The cap is per invocation (the SDK counts turns per query), so the wording
 * says "this run", not "in total".
 */
export function turnBudgetHint(maxTurns: number): string {
    return [
        `Turn budget: this run is hard-capped at ${maxTurns} assistant turns; ` +
            "the run is cut off immediately when the cap is reached.",
        "- Batch independent tool calls into a single turn instead of issuing them one by one.",
        "- Converge early: avoid exploratory detours that do not serve the task.",
        "- Keep your latest message self-contained, stating your findings and conclusions so far, " +
            "because if the run is cut off that message is what gets returned.",
    ].join("\n");
}
