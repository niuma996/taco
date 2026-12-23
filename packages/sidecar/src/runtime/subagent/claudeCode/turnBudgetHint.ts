/**
 * turnBudgetHint — static per-run turn-cap text for Claude Code system prompt (SDK has no mid-run context channel).
 * Pure function of maxTurns (no clock/random — byte-identical prefix for cache stability across resumes); says 'this run' since SDK counts per query.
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
