/**
 * The first-party deferred-tool candidates a workspace registers.
 *
 * Core deferred tools. PDF editing is an official plugin, so it is absent
 * here even though its file-access declarations stay reserved.
 */

import type { ToolCandidate } from "../runtime/harness/deferredToolRegistry.ts";
import { configToolCandidates } from "./configCandidates.ts";
import { sessionHistoryToolCandidates } from "./sessionSearch.ts";

export function builtinToolCandidates(scopeKind: "local" | "im" | "bot"): ToolCandidate[] {
    return [
        ...configToolCandidates(),
        // Not offered to IM workspaces: a third party drives those, and
        // the transcripts are the user's private history.
        ...(scopeKind === "im" ? [] : sessionHistoryToolCandidates()),
    ];
}
