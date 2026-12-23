/**
 * Session titleSource provenance — separate value record distinguishing 'placeholder' (60-char truncation on prompt), 'summary' (LLM title), 'user' (explicit rename, terminal) since pi.session.name has no origin tag.
 * Kept separate from facts record because writeSessionFacts replaces whole facts record (folding would erase provenance).
 */

import { harnessContext } from "../../lib/harnessContext.ts";
import type { Context, Session } from "../pi/types.ts";
import { value } from "../pi/values.ts";

/** Who last wrote this session's title. See file doc for the three-way distinction. */
export type TitleSource = "placeholder" | "summary" | "user";

/** Address of the title-provenance record. One per session. */
const SESSION_TITLE_SOURCE = value<TitleSource>("taco.session.titleSource");
/** Namespace string baked into `SESSION_TITLE_SOURCE`. The JSONL scanner matches this. */
export const SESSION_TITLE_SOURCE_NAMESPACE = SESSION_TITLE_SOURCE.namespace;

/** Record who just set this session's title. */
export async function writeTitleSource(
    session: Session,
    source: TitleSource,
    context: Context = harnessContext,
): Promise<void> {
    await session.setValue(SESSION_TITLE_SOURCE, source, context);
}
