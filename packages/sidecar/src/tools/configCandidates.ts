/**
 * Config deferred tool candidates — listed in <deferred_tools> and loaded via addTools (non-resident to save per-request schema tokens).
 * Local-main-session-only boundary enforced inside tools via configToolsAllowed, not at candidate level (candidates workspace-level, don't know loading session).
 */

import type { ToolCandidate } from "../runtime/harness/deferredToolRegistry.ts";
import { createConfigTools } from "./config.ts";

export function configToolCandidates(): ToolCandidate[] {
    return [
        {
            name: "configGet",
            summary:
                "Read the global application configuration (default model, thinking level, " +
                "system prompt, command permissions). Secrets come back masked.",
            loading: "deferred",
            source: "builtin",
            load: async () => createConfigTools().configGet,
        },
        {
            name: "configPatch",
            summary:
                "Change the global application configuration. The user approves each change " +
                "before it is written. API keys, providers, MCP servers, channels, the " +
                "outbound User-Agent and the product name are not settable here.",
            loading: "deferred",
            source: "builtin",
            load: async () => createConfigTools().configPatch,
        },
    ];
}
