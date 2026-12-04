/**
 * skillReinjector — per-session pending queue + compaction recovery.
 *
 * State lives in the closure returned by `buildSkillReinjector`: each harness
 * gets its own buckets, so workspace A cannot see workspace B's activations.
 *
 * The hook drops stale `pendingInjections` (TTL 5 min) and splices drained
 * messages + skills compacted away before the last user message.
 */

import { officecliMissingNote } from "../lib/officecliHint.ts";
import type { AgentMessage, Skill, TextContent } from "../runtime/pi/types.ts";
import { findBalancedTagsSkippingFences } from "../tags/fenceAware.ts";
import { createSkillBodyMessage } from "./skillMessages.ts";

const PENDING_TTL_MS = 5 * 60 * 1000; // 5 minutes
/** Default number of compactions an invoked skill survives before becoming compressible. */
export const DEFAULT_MAX_SKILL_COMPACTIONS = 1;
/** Default number of idle user turns after which an invoked skill stops auto-reinjecting. */
export const DEFAULT_MAX_SKILL_IDLE_TURNS = 8;

// ─── content text extraction ───────────────────────────────────────────────────

/** Extract all plain text from a message's content field (string or ContentBlock[]).
 *  Non-text content (undefined / custom AgentMessage variants without a content
 *  array, e.g. error messages) yields "" — callers only need the skill_body text. */
function extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((block): block is TextContent => block?.type === "text")
        .map((b) => b.text)
        .join("\n");
}

/** Collect every `<skill_body name="…">` skill name present in the message list.
 *  Colon-form `<skill_body:NAME>` is not a balanced tag and is ignored. */
function findInjectedSkillNames(messages: readonly AgentMessage[]): Set<string> {
    const names = new Set<string>();
    for (const msg of messages) {
        const content = (msg as { content?: unknown }).content;
        if (typeof content === "string") {
            if (!content.includes("<skill_body")) continue;
        } else if (Array.isArray(content)) {
            let hasTag = false;
            for (const block of content) {
                if (block?.type === "text" && block.text?.includes("<skill_body")) {
                    hasTag = true;
                    break;
                }
            }
            if (!hasTag) continue;
        } else {
            continue;
        }
        const text = extractText(content);
        if (!text) continue;
        for (const match of findBalancedTagsSkippingFences(text, "skill_body")) {
            const name = match.attrs.name;
            if (name) names.add(name);
        }
    }
    return names;
}

// ─── public API ───────────────────────────────────────────────────────────────

export interface SkillStore {
    readonly skills: readonly Skill[];
}

/** Handle returned from `buildSkillReinjector` — gives SkillTool a way to push
 *  state without leaking into module scope. */
export interface SkillReinjectorHandle {
    /** Register a skill as invoked so the reinjector protects it from compaction loss. */
    markInvoked(name: string): void;
    /** Enqueue a skill body message for injection on the next context pass. */
    enqueueInlineInjection(msg: AgentMessage): void;
    /**
     * Advance compaction survival counters and retire skills that have exceeded
     * their active window so they stop re-injecting verbatim forever.
     */
    onCompaction?: () => void;
    /**
     * True when `name` was invoked (or re-invoked) since the last compaction,
     * allowing a re-activated skill to be pinned verbatim for a fresh cycle.
     */
    isFreshlyInvoked?: (name: string) => boolean;
    /**
     * Skill names retiring on the next compaction (either already retired by
     * idle turns or about to exceed `maxCompactionsSurvived`) so the compaction
     * summary can record a 1-line reload index.
     */
    getRetiringSkills?: () => string[];
}

interface InvokedSkillState {
    invokedAt: number;
    compactionsSurvived: number;
    turnsSinceUsed: number;
}

function isSkillBodyMessage(msg: AgentMessage): boolean {
    const content = (msg as { content?: unknown }).content;
    if (typeof content === "string") return content.includes("<skill_body");
    if (Array.isArray(content)) {
        return content.some(
            (block) =>
                block?.type === "text" &&
                typeof block.text === "string" &&
                block.text.includes("<skill_body"),
        );
    }
    return false;
}

function findLastUserTurnKey(messages: readonly AgentMessage[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.role === "user" && !isSkillBodyMessage(msg)) {
            const ts = (msg as { timestamp?: unknown }).timestamp;
            return `${i}:${typeof ts === "number" ? ts : ""}`;
        }
    }
    return undefined;
}

/**
 * Build a `context` hook for skill body injection, plus a handle the SkillTool
 * uses to push state into the hook's session-local buckets.
 *
 * Both pieces share the same closure — disposing the harness (and hence the
 * hook) implicitly drops the state. No module globals.
 */
export function buildSkillReinjector(
    store: SkillStore,
    options?: {
        commandOnPath?: (name: string) => boolean;
        maxCompactionsSurvived?: number;
        maxIdleTurns?: number;
    },
): {
    hook: (event: { messages: AgentMessage[] }) => { messages: AgentMessage[] };
    handle: SkillReinjectorHandle;
} {
    const maxCompactionsSurvived = options?.maxCompactionsSurvived ?? DEFAULT_MAX_SKILL_COMPACTIONS;
    const maxIdleTurns = options?.maxIdleTurns ?? DEFAULT_MAX_SKILL_IDLE_TURNS;

    /** Skills marked as invoked in this session. */
    const invokedSkills = new Map<string, InvokedSkillState>();
    /** Skills retired by idle-turn expiry awaiting inclusion in the next compaction summary index. */
    const retiredForIndex = new Set<string>();
    /** One-shot messages to inject on the next context pass. */
    const pendingInjections: AgentMessage[] = [];
    let lastUserTurnKey: string | undefined;

    const handle: SkillReinjectorHandle = {
        markInvoked(name) {
            retiredForIndex.delete(name);
            invokedSkills.set(name, {
                invokedAt: Date.now(),
                compactionsSurvived: 0,
                turnsSinceUsed: 0,
            });
        },
        enqueueInlineInjection(msg) {
            pendingInjections.push(msg);
        },
        onCompaction() {
            for (const [name, state] of invokedSkills.entries()) {
                state.compactionsSurvived += 1;
                if (state.compactionsSurvived > maxCompactionsSurvived) {
                    invokedSkills.delete(name);
                }
            }
            retiredForIndex.clear();
            // Reset turn-key tracking across compaction since message indices shift.
            lastUserTurnKey = undefined;
        },
        isFreshlyInvoked(name) {
            const state = invokedSkills.get(name);
            return state !== undefined && state.compactionsSurvived === 0;
        },
        getRetiringSkills() {
            const retiring = new Set<string>(retiredForIndex);
            for (const [name, state] of invokedSkills.entries()) {
                if (state.compactionsSurvived + 1 > maxCompactionsSurvived) {
                    retiring.add(name);
                }
            }
            return [...retiring];
        },
    };

    const hook = (event: { messages: AgentMessage[] }): { messages: AgentMessage[] } => {
        if (invokedSkills.size === 0 && pendingInjections.length === 0) {
            return { messages: event.messages };
        }

        const now = Date.now();

        // Advance idle-turn counters when a new user turn arrives.
        const currentUserTurnKey = findLastUserTurnKey(event.messages);
        if (currentUserTurnKey !== undefined && currentUserTurnKey !== lastUserTurnKey) {
            if (lastUserTurnKey !== undefined) {
                for (const [name, state] of invokedSkills.entries()) {
                    state.turnsSinceUsed += 1;
                    if (state.turnsSinceUsed > maxIdleTurns) {
                        invokedSkills.delete(name);
                        retiredForIndex.add(name);
                    }
                }
            }
            lastUserTurnKey = currentUserTurnKey;
        }

        // 1. Drop stale pending injections
        while (
            pendingInjections.length > 0 &&
            now - (pendingInjections[0]?.timestamp ?? 0) > PENDING_TTL_MS
        ) {
            pendingInjections.shift();
        }

        // 2. Drain one-shot injections
        const drained = pendingInjections.splice(0, pendingInjections.length);

        // 3. Find active skills that were compacted away
        const inContext = findInjectedSkillNames(event.messages);
        const toReinject: AgentMessage[] = [];
        for (const name of invokedSkills.keys()) {
            if (!inContext.has(name)) {
                const skill = store.skills.find((s) => s.name === name);
                if (skill) {
                    const note = officecliMissingNote(skill.name, options?.commandOnPath);
                    const body = note
                        ? { ...skill, content: `${note}\n\n${skill.content}` }
                        : skill;
                    toReinject.push(createSkillBodyMessage(body));
                }
            }
        }

        if (drained.length === 0 && toReinject.length === 0) {
            return { messages: event.messages };
        }

        // Splice before the last user message (preserves conversational flow).
        // Mutated in-place because pi-agent-core's emitHook is last-writer-wins
        // and all context hooks share the same event.messages reference.
        let lastUserIdx = -1;
        for (let i = event.messages.length - 1; i >= 0; i--) {
            if (event.messages[i]?.role === "user") {
                lastUserIdx = i;
                break;
            }
        }
        const insertAt = lastUserIdx >= 0 ? lastUserIdx : event.messages.length;

        event.messages.splice(insertAt, 0, ...drained, ...toReinject);
        return { messages: event.messages };
    };

    return { hook, handle };
}
