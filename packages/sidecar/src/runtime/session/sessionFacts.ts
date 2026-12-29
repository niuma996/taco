/**
 * Taco-owned session facts (subagent kind/agentType/depth, forked parent transcript) stored in the session key/value store.
 * New child sessions persist facts atomically via `initialValues`; getters and `writeSessionFactsIfAbsent` keep safe fallbacks for legacy pre-0.5.0 child sessions on disk.
 */

import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import type { Context, Session } from "../pi/types.ts";
import { value } from "../pi/values.ts";

const log = createLogger("sidecar.sessionFacts");

/** Durable per-session facts owned by the sidecar. */
export interface SessionFacts {
    /** "subagent" for spawned child sessions; absent/"main" for user sessions. */
    kind?: "main" | "subagent";
    /** Registered agent definition name, for subagent sessions. */
    agentType?: string;
    /** Engine that ran this subagent; absent = "standard". */
    runtime?: "standard" | "claude-code" | "codex" | "acp";
    /** Spawn-chain depth. 0 for a user session, parent+1 for a subagent. */
    depth?: number;
    /**
     * Rendered parent transcript captured at spawn time, for `context: "fork"`
     * subagents. Persisted so a resume re-injects byte-identical context.
     */
    forkedContext?: string;
    /** Parent session id, for subagent sessions. */
    parentSessionId?: string;
    /** Parent tool-call id that spawned this session. */
    parentToolCallId?: string;
    /** Source main session id when created via `session.fork`. */
    forkedFromSessionId?: string;
    /** Entry id on the source session where this fork branched off. */
    forkedFromEntryId?: string;
    /** Timestamp when this fork was created (used to sort new forks to the top). */
    forkedAt?: number;
    /** Ancestor main session ids whose attachments/subagent-results this fork may reference. */
    inheritedSessionIds?: string[];
}

/** Address of the session-facts record. One per session. */
export const SESSION_FACTS = value<SessionFacts>("taco.session.facts");

/** Cursor marking the last entry processed by memory extraction on this branch. */
export const MEMORY_EXTRACTION_CURSOR = value<string>("taco.memory.extractionCursor");

/**
 * Read the sidecar's facts for a session.
 *
 * Returns `{}` when absent — a plain user session never writes them.
 */
export async function readSessionFacts(
    session: Session,
    context: Context = harnessContext,
): Promise<SessionFacts> {
    const stored = await session.getValue(SESSION_FACTS, context);
    return stored?.value ?? {};
}

/**
 * Write the sidecar's facts for a session, replacing any previous record.
 *
 * New child sessions persist facts atomically via `initialValues`. This helper
 * replaces the complete facts record when writing explicitly or backfilling.
 */
export async function writeSessionFacts(
    session: Session,
    facts: SessionFacts,
    context: Context = harnessContext,
): Promise<void> {
    await session.setValue(SESSION_FACTS, facts, context);
}

/**
 * Persist facts only when the session has none yet.
 *
 * Legacy backfill guard for pre-0.5.0 child sessions whose header carries
 * `parentSessionId` without facts (new child sessions write facts atomically
 * via `initialValues`). Never overwrites a complete record.
 */
export async function writeSessionFactsIfAbsent(
    session: Session,
    facts: SessionFacts,
    context: Context = harnessContext,
): Promise<boolean> {
    const existing = await readSessionFacts(session, context);
    if (existing.kind !== undefined || existing.parentSessionId !== undefined) return false;
    await writeSessionFacts(session, facts, context);
    return true;
}

/**
 * True when this session must stay off the user-facing list.
 *
 * Hidden if facts.kind is "subagent", or — when kind is absent — if the
 * header or facts carry a parentSessionId (legacy pre-0.5.0 child sessions
 * whose facts write was interrupted). kind "main" always stays visible. A
 * facts-less session with no parent is a user session, including every
 * pre-0.85 conversation that never wrote facts.
 */
export function isHiddenSubagentSession(
    facts: SessionFacts,
    headerParentSessionId?: string,
): boolean {
    if (facts.kind === "subagent") return true;
    if (facts.kind === "main") return false;
    return headerParentSessionId !== undefined || facts.parentSessionId !== undefined;
}

/**
 * Parent depth for the recursion guard, tolerating legacy pre-0.5.0 sessions
 * lacking a depth fact.
 *
 * A user session never writes facts, so `depth` is absent and the answer is
 * 0 — that is the common path, not a failure. Warn only when the parent
 * looks like a subagent (kind or parentSessionId present) yet still has no
 * depth: defaulting to 0 would let a depth-1 child spawn depth-1
 * grandchildren.
 */
export function resolveParentDepth(facts: SessionFacts, context: Record<string, unknown>): number {
    if (facts.depth !== undefined) return facts.depth;
    if (facts.kind === "subagent" || facts.parentSessionId !== undefined) {
        log.warn(
            "parent session has no depth fact; defaulting to 0 — recursion guard may be inactive",
            context,
        );
    }
    return 0;
}
