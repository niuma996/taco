/**
 * Branch-scoped session reads — funnel all sidecar branch reads here.
 * pi 0.85 Session.findEntries scans whole append log ignoring parent chain (wrong on forked/navigated sessions, silent data error); Branch.findEntries walks parent chain from tip (correct semantics). Lane name = branch namespace via branchTip(<lane name>) (default 'main').
 */

import { harnessContext } from "../../lib/harnessContext.ts";
import { textBlocks } from "../../lib/textBlocks.ts";
import { applyTuiVisibilityToContent } from "../../tags/index.ts";
import type { AgentMessage, Context, Entry, ReadOnlySession, Session } from "../pi/types.ts";
import {
    buildContextEntries,
    isContextMessage,
    sessionEntryToContextMessages,
} from "../pi/values.ts";

/** The harness's default lane, and therefore the default branch name. */
export const MAIN_BRANCH = "main";

/**
 * findBranchEntries — oldest-first entries on main branch (Branch.findEntries defaults newestFirst, so explicit oldestFirst avoids reversing). Returns [] when branch tip not yet created.
 */
export async function findBranchEntries(
    session: ReadOnlySession,
    context: Context = harnessContext,
): Promise<Entry[]> {
    const branch = await session.branch(MAIN_BRANCH, context);
    if (branch === undefined) return [];
    return branch.findEntries({ order: "oldestFirst" }, context);
}

/**
 * The main branch's tip entry id, or `null` when the branch has no entries.
 */
export async function findBranchTipId(
    session: Session,
    context: Context = harnessContext,
): Promise<string | null> {
    const branch = await session.branch(MAIN_BRANCH, context);
    if (branch === undefined) return null;
    return branch.getTipId(context);
}

/**
 * The message list the model would see for the current branch.
 *
 * Entries before the most recent compaction are dropped in favour of that
 * compaction's summary, which is what makes this a context view rather than
 * a full transcript.
 */
export async function buildBranchContext(
    session: Session,
    context: Context = harnessContext,
): Promise<AgentMessage[]> {
    const entries = await findBranchEntries(session, context);
    return buildContextEntries(entries).flatMap(sessionEntryToContextMessages);
}

/** Original conversational text and identities, excluding generated summaries and hidden notices. */
export function buildMemoryExtractionMessagesFromEntries(
    entries: readonly Entry[],
): AgentMessage[] {
    return entries.flatMap((entry) => {
        if (
            entry.type !== "message" ||
            !isContextMessage(entry.message) ||
            (entry.message.role !== "user" && entry.message.role !== "assistant")
        )
            return [];
        const raw =
            typeof entry.message.content === "string"
                ? entry.message.content
                : entry.message.content.filter((block) => block.type === "text");
        const content = applyTuiVisibilityToContent(raw);
        const text = typeof content === "string" ? content : textBlocks(content).join("\n");
        return text.trim()
            ? [
                  {
                      ...entry.message,
                      content: text,
                      memoryEntryId: entry.id,
                  } as unknown as AgentMessage,
              ]
            : [];
    });
}

/** Last entry id visible to memory extraction on the given branch slice, or `null`. */
export function findLastMemoryExtractionEntryId(entries: readonly Entry[]): string | null {
    const messages = buildMemoryExtractionMessagesFromEntries(entries);
    const last = messages.at(-1) as { memoryEntryId?: unknown } | undefined;
    return typeof last?.memoryEntryId === "string" ? last.memoryEntryId : null;
}

/** Original conversational text and identities, excluding generated summaries and hidden notices. */
export async function buildMemoryExtractionMessages(session: Session): Promise<AgentMessage[]> {
    const entries = await findBranchEntries(session);
    return buildMemoryExtractionMessagesFromEntries(entries);
}
