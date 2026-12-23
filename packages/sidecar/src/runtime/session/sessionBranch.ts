/**
 * Branch-scoped session reads — funnel all sidecar branch reads here.
 * pi 0.85 Session.findEntries scans whole append log ignoring parent chain (wrong on forked/navigated sessions, silent data error); Branch.findEntries walks parent chain from tip (correct semantics). Lane name = branch namespace via branchTip(<lane name>) (default 'main').
 */

import { harnessContext } from "../../lib/harnessContext.ts";
import { textBlocks } from "../../lib/textBlocks.ts";
import { applyTuiVisibilityToContent } from "../../tags/index.ts";
import type { AgentMessage, Context, Entry, Session } from "../pi/types.ts";
import { createBranchSummaryMessage, createCompactionSummaryMessage } from "../pi/values.ts";

/** The harness's default lane, and therefore the default branch name. */
export const MAIN_BRANCH = "main";

/**
 * findBranchEntries — oldest-first entries on main branch (Branch.findEntries defaults newestFirst, so explicit oldestFirst avoids reversing). Returns [] when branch tip not yet created.
 */
export async function findBranchEntries(
    session: Session,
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
 * Whether a message belongs in model context.
 *
 * Failed, aborted and deferred assistant turns are persisted for the
 * transcript but withheld from the model. Mirrors pi's `isContextMessage`.
 */
function isContextMessage(message: AgentMessage): boolean {
    return (
        message.role !== "assistant" ||
        (message.stopReason !== "error" &&
            message.stopReason !== "aborted" &&
            message.stopReason !== "deferred")
    );
}

/**
 * Local reproduction of pi unexported sessionEntryToContextMessages (still absent through 0.86.1): custom entries project to [] because sidecar tags inject via context hooks (unlike pi entryProjector/buildSessionContext).
 * Remove this and buildBranchContext cutoff loop once pi exports sessionEntryToContextMessages/buildContextEntries (pi issue #9309).
 */
function entryToContextMessages(entry: Entry): AgentMessage[] {
    switch (entry.type) {
        case "message":
            return isContextMessage(entry.message) ? [entry.message] : [];
        case "compaction":
            return [
                createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp),
                ...entry.retainedTail.filter(isContextMessage),
            ];
        case "branch_summary":
            return entry.summary
                ? [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)]
                : [];
        case "custom":
            return [];
    }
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

    // Everything at or after the newest compaction; the compaction entry
    // itself projects to a summary message standing in for the prefix.
    let start = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]?.type === "compaction") {
            start = i;
            break;
        }
    }

    const messages: AgentMessage[] = [];
    for (let i = start; i < entries.length; i++) {
        const entry = entries[i];
        if (entry !== undefined) messages.push(...entryToContextMessages(entry));
    }
    return messages;
}

/** Original conversational text and identities, excluding generated summaries and hidden notices. */
export async function buildMemoryExtractionMessages(session: Session): Promise<AgentMessage[]> {
    const entries = await findBranchEntries(session);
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
