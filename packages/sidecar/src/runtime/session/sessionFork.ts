/**
 * Fork a main session's branch into a new independent main session.
 *
 * Uses pi-harness `openReadOnly` for lock-free target validation, advances
 * assistant `at` targets across contiguous settled `toolResult`s, recorded
 * `<ask_user_context>` answers, and adjacent `compaction` entries, and writes
 * Taco-owned facts/title/memory-cursor before closing the handle returned by
 * `repo.fork()`.
 *
 * Known boundaries (accepted by design):
 * - `taco.subagent.runTimes` is not inherited; forked histories omit subagent durations.
 * - Deleting the source session cascades its subagent transcripts, so queued
 *   `chatToAgent` receipts from the source can no longer rehydrate after source delete.
 * - A concurrent `session.delete` + `session.fork` on the same source session is an
 *   accepted low-probability window for auxiliary-directory GC.
 */

import { asSessionId, ErrorCodes, type SessionId, type SupportedLocale } from "@taco-ai/protocol";
import { DomainError } from "../../lib/domainError.ts";
import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { parseAskUserContext } from "../../tags/askUserRehydrate.ts";
import type { Entry, JsonlSessionMetadata, JsonlSessionRepo, Session } from "../pi/types.ts";
import { isContextMessage, uuidv7 } from "../pi/values.ts";
import {
    findBranchEntries,
    findLastMemoryExtractionEntryId,
    MAIN_BRANCH,
} from "./sessionBranch.ts";
import { MEMORY_EXTRACTION_CURSOR, type SessionFacts, writeSessionFacts } from "./sessionFacts.ts";
import { writeTitleSource } from "./sessionTitleSource.ts";

const log = createLogger("sidecar.sessionFork");

export interface ForkSessionOptions {
    readonly entryId: string;
    readonly position?: "at" | "before";
    readonly title?: string;
    readonly uiLocale?: SupportedLocale;
    readonly newSessionId?: SessionId;
}

export interface ForkSessionOutcome {
    readonly metadata: JsonlSessionMetadata;
    readonly name: string;
    readonly forkedAt: number;
    readonly messageCount: number;
    readonly forkedFromSessionId: SessionId;
    readonly forkedFromEntryId: string;
}

export interface ForkSessionDeps {
    readonly repo: JsonlSessionRepo;
    readonly sessionsRoot: string;
    readonly openSession: (sessionId: SessionId) => Promise<JsonlSessionMetadata>;
    readonly getAttachedSession: (sessionId: SessionId) => Session | undefined;
    readonly getSessionFacts: (sessionId: SessionId) => Promise<SessionFacts>;
    readonly getSessionName: (sessionId: SessionId) => Promise<string | undefined>;
    readonly withSlot: <T>(sessionId: SessionId, task: () => Promise<T>) => Promise<T>;
    readonly recordCreated: (sessionId: SessionId, meta: JsonlSessionMetadata) => void;
    readonly invalidateListCache: () => void;
}

function collectToolCallIds(content: unknown): string[] {
    if (!Array.isArray(content)) return [];
    const ids: string[] = [];
    for (const block of content) {
        if (
            block &&
            typeof block === "object" &&
            (block as { type?: unknown }).type === "toolCall" &&
            typeof (block as { id?: unknown }).id === "string"
        ) {
            ids.push((block as { id: string }).id);
        }
    }
    return ids;
}

function isWaitingInteractionResult(message: unknown): boolean {
    if (!message || typeof message !== "object") return false;
    const msg = message as { toolName?: unknown; details?: unknown };
    if (msg.toolName !== "askUser" && msg.toolName !== "planExit") return false;
    return (msg.details as { waiting?: unknown } | undefined)?.waiting === true;
}

function entryUserText(entry: Entry): string | null {
    if (entry.type !== "message" || entry.message.role !== "user") return null;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .map((b) =>
                b && typeof b === "object" && (b as { type?: unknown }).type === "text"
                    ? String((b as { text?: unknown }).text ?? "")
                    : "",
            )
            .join("");
    }
    return null;
}

function defaultForkTitle(
    sourceName: string | undefined,
    uiLocale: SupportedLocale | undefined,
): string {
    const trimmed = sourceName?.trim();
    if (uiLocale === "zh") {
        return trimmed ? `${trimmed} (分支)` : "分支会话";
    }
    return trimmed ? `${trimmed} (Fork)` : "Forked session";
}

function mapRepoForkError(err: unknown): DomainError | undefined {
    const message = err instanceof Error ? err.message : String(err);
    if (
        /legacy v3/i.test(message) ||
        /Unknown source branch/i.test(message) ||
        /not a configured AgentLane/i.test(message) ||
        /not on source branch/i.test(message)
    ) {
        return new DomainError(ErrorCodes.InvalidState, message);
    }
    return undefined;
}

function resolveForkTarget(
    entries: readonly Entry[],
    entryId: string,
    requestedPosition: "at" | "before" | undefined,
): {
    effectiveEntryId: string;
    effectivePosition: "at" | "before";
    messageCount: number;
    memoryCursorId: string | null;
} {
    const targetIdx = entries.findIndex((entry) => entry.id === entryId);
    if (targetIdx < 0) {
        throw new DomainError(ErrorCodes.InvalidParams, "fork entry not found on session branch");
    }
    const target = entries[targetIdx];
    const targetMessage = target.type === "message" ? target.message : undefined;
    const position: "at" | "before" =
        requestedPosition ?? (targetMessage?.role === "user" ? "before" : "at");

    if (position === "before") {
        const prefix = entries.slice(0, targetIdx);
        const messageCount = prefix.filter((entry) => entry.type === "message").length;
        return {
            effectiveEntryId: entryId,
            effectivePosition: "before",
            messageCount,
            memoryCursorId: findLastMemoryExtractionEntryId(prefix),
        };
    }

    if (target.type !== "message") {
        throw new DomainError(ErrorCodes.InvalidParams, "fork target must be a message entry");
    }

    let endIdx = targetIdx;
    if (target.message.role === "assistant") {
        if (!isContextMessage(target.message)) {
            throw new DomainError(
                ErrorCodes.InvalidState,
                "cannot fork at an aborted, errored, or deferred assistant message",
            );
        }
        const toolCallIds = collectToolCallIds(target.message.content);
        let sawWaitingInteraction = false;
        if (toolCallIds.length > 0) {
            const matched = new Set<string>();
            const expected = new Set(toolCallIds);
            while (endIdx + 1 < entries.length) {
                const next = entries[endIdx + 1];
                if (next.type !== "message" || next.message.role !== "toolResult") break;
                const toolCallId = (next.message as { toolCallId?: unknown }).toolCallId;
                if (typeof toolCallId !== "string" || !expected.has(toolCallId)) break;
                if (isWaitingInteractionResult(next.message)) {
                    sawWaitingInteraction = true;
                }
                matched.add(toolCallId);
                endIdx++;
            }
            if (matched.size < expected.size) {
                throw new DomainError(
                    ErrorCodes.InvalidState,
                    "cannot fork an assistant turn with pending tool calls",
                );
            }
        }
        if (sawWaitingInteraction) {
            // Persisted toolResults never rewrite details.waiting; a later user
            // message (typically the hidden <ask_user_context> answer) resolves it.
            const laterUserExists = entries
                .slice(endIdx + 1)
                .some((entry) => entry.type === "message" && entry.message.role === "user");
            if (!laterUserExists) {
                throw new DomainError(
                    ErrorCodes.InvalidState,
                    "cannot fork an assistant turn awaiting user input",
                );
            }
            const nextEntry = entries[endIdx + 1];
            const nextUserText = nextEntry ? entryUserText(nextEntry) : null;
            if (nextUserText !== null && parseAskUserContext(nextUserText) !== null) {
                // Keep the hidden answer entry so the fork does not resurrect waiting: true.
                endIdx++;
            }
            // Otherwise the user skipped the card with a plain follow-up message;
            // stopping at the waiting toolResult is intentional so the new branch
            // rewinds before that skipped reply and can answer or skip anew.
        }
        // Keep immediately following compaction entries so already-paid summaries survive the fork.
        while (endIdx + 1 < entries.length && entries[endIdx + 1].type === "compaction") {
            endIdx++;
        }
    }

    const prefix = entries.slice(0, endIdx + 1);
    const messageCount = prefix.filter((entry) => entry.type === "message").length;
    return {
        effectiveEntryId: entries[endIdx].id,
        effectivePosition: "at",
        messageCount,
        memoryCursorId: findLastMemoryExtractionEntryId(prefix),
    };
}

async function readSourceEntries(
    deps: ForkSessionDeps,
    sourceSessionId: SessionId,
    sourceMeta: JsonlSessionMetadata,
): Promise<Entry[]> {
    const attached = deps.getAttachedSession(sourceSessionId);
    if (attached) return await findBranchEntries(attached);
    const reader = await deps.repo.openReadOnly(sourceMeta, harnessContext);
    try {
        return await findBranchEntries(reader);
    } finally {
        await reader.close(harnessContext);
    }
}

export async function forkPersistedSession(
    deps: ForkSessionDeps,
    sourceSessionId: SessionId,
    opts: ForkSessionOptions,
): Promise<ForkSessionOutcome> {
    const sourceMeta = await deps.openSession(sourceSessionId);
    const [entries, sourceFacts, sourceName] = await Promise.all([
        readSourceEntries(deps, sourceSessionId, sourceMeta),
        deps.getSessionFacts(sourceSessionId),
        deps.getSessionName(sourceSessionId),
    ]);

    const { effectiveEntryId, effectivePosition, messageCount, memoryCursorId } = resolveForkTarget(
        entries,
        opts.entryId,
        opts.position,
    );

    // Always inherit sourceSessionId whenever messages are copied so attachments
    // and subagent-results created after fork (e.g. settling background children)
    // remain protected against premature deletion.
    const inheritedSessionIds =
        messageCount > 0
            ? [...new Set([...(sourceFacts.inheritedSessionIds ?? []), sourceSessionId])]
            : [];

    const explicitTitle = opts.title?.trim();
    const forkTitle = explicitTitle || defaultForkTitle(sourceName, opts.uiLocale);
    const titleSource = explicitTitle ? "user" : "placeholder";
    const newSessionId = opts.newSessionId ?? asSessionId(uuidv7());
    const forkedAt = Date.now();

    const metadata = await deps.withSlot(newSessionId, async () => {
        let forked: Session<JsonlSessionMetadata>;
        try {
            forked = await deps.repo.fork(
                sourceMeta,
                {
                    scope: "branch",
                    branch: MAIN_BRANCH,
                    entryId: effectiveEntryId,
                    position: effectivePosition,
                    id: newSessionId,
                },
                harnessContext,
            );
        } catch (err) {
            const mapped = mapRepoForkError(err);
            if (mapped) throw mapped;
            throw err;
        }

        const forkedMeta = forked.metadata;
        let setupSucceeded = false;
        try {
            const facts: SessionFacts = {
                kind: "main",
                forkedFromSessionId: sourceSessionId,
                forkedFromEntryId: opts.entryId,
                forkedAt,
                ...(inheritedSessionIds.length > 0 ? { inheritedSessionIds } : {}),
            };
            await writeSessionFacts(forked, facts, harnessContext);
            await forked.setName(forkTitle, harnessContext);
            await writeTitleSource(forked, titleSource, harnessContext);
            if (memoryCursorId !== null) {
                await forked.setValue(MEMORY_EXTRACTION_CURSOR, memoryCursorId, harnessContext);
            }
            setupSucceeded = true;
            return forkedMeta;
        } finally {
            await forked.close(harnessContext).catch((closeErr: unknown) => {
                log.warn("failed to close forked session handle", newSessionId, closeErr);
            });
            if (!setupSucceeded) {
                await deps.repo.delete(forkedMeta, harnessContext).catch((delErr: unknown) => {
                    log.warn("failed to roll back forked session file", newSessionId, delErr);
                });
            }
        }
    });

    deps.recordCreated(newSessionId, metadata);
    deps.invalidateListCache();
    return {
        metadata,
        name: forkTitle,
        forkedAt,
        messageCount,
        forkedFromSessionId: sourceSessionId,
        forkedFromEntryId: opts.entryId,
    };
}
