/**
 * viewUserContent — sole rule for client view of stored user message: strips hidden attachments tag so bubble shows user-typed text (matching optimistic bubble on echo) without absolute file paths. Used by live push, history replay and snapshots.
 */

import type {
    AgentMessageProvenance,
    MessageAttachment,
    ProtocolContentBlock,
    UserMessageSegment,
} from "@taco-ai/protocol";

import type { TextContent } from "../runtime/pi/types.ts";
import { projectBotMessageText } from "../tags/botMessageView.ts";
import { findBalancedTagsSkippingFences } from "../tags/fenceAware.ts";
import { isContentEmptyAfterVisibility } from "../tags/index.ts";
import { MESSAGE_META_TAG } from "../tags/messageMeta.ts";
import {
    stripEphemeralTagWrappers,
    stripHiddenTagsInMarkdown,
    stripNonAuthorTags,
} from "../tags/policy/visibility.ts";
import { parseAttachmentsTags } from "./attachmentsTag.ts";
import { projectQuotedText } from "./quotedMessageView.ts";

type Content = string | ProtocolContentBlock[];

export interface UserMessageView {
    /** Author text and client images, excluding hidden and quoted blocks. */
    content: Content;
    /** Attachments not already represented in a quote segment. */
    attachments: MessageAttachment[];
    /** Ordered text and quote segments when the message contains a quote. */
    userSegments?: UserMessageSegment[];
    /** Source metadata for an agent collaboration envelope, when present. */
    agentProvenance?: AgentMessageProvenance;
    /**
     * True when there is nothing to render: no visible text, no image block and
     * no attachment. A message that is only attachments is not empty, even
     * though its text is blank once the tag is gone.
     */
    empty: boolean;
}

function agentProvenance(content: Content): AgentMessageProvenance | undefined {
    const text = stripHiddenTagsInMarkdown(rawText(content)).trim();
    const envelopes = findBalancedTagsSkippingFences(text, "agent_message");
    const envelope = envelopes[0];
    if (
        !envelope ||
        envelopes.length !== 1 ||
        envelope.range[0] !== 0 ||
        envelope.range[1] !== text.length
    )
        return undefined;
    const { id, from, relation } = envelope.attrs;
    if (relation !== "parent" && relation !== "peer") return undefined;
    return {
        ...(id ? { messageId: id } : {}),
        ...(from ? { senderSessionId: from } : {}),
        relation,
    };
}

function unwrapAgentText(text: string): string {
    const source = stripHiddenTagsInMarkdown(text).trim();
    const envelope = findBalancedTagsSkippingFences(source, "agent_message")[0];
    // tagWrap adds one newline on each side; preserve whitespace in the body itself.
    return envelope?.range[0] === 0 && envelope.range[1] === source.length
        ? envelope.inner.replace(/^\n/, "").replace(/\n$/, "")
        : text;
}

function rawText(content: Content): string {
    if (typeof content === "string") return content;
    return content
        .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
}

/**
 * The tag is appended after the user's text ("hello\n\n<attachments>…"), so
 * stripping it leaves a trailing blank run. Trim it, or the echo's text would
 * never equal the trimmed text the client showed optimistically.
 */
function trimTrailing(content: Content): Content {
    if (typeof content === "string") return content.trimEnd();
    return content.map((b) => (b.type === "text" ? { ...b, text: b.text.trimEnd() } : b));
}

/**
 * dropInlinedAttachmentImages — vision model gets inlined image blocks after client images (per tag inlined="1" count); strip exactly that many trailing inlined images from view so chips don't render twice and echo matches bubble without inline images (never drops client-sent images).
 */
function dropInlinedAttachmentImages(
    content: Content,
    attachments: readonly MessageAttachment[],
): Content {
    if (typeof content === "string") return content;
    const inlined = attachments.filter((a) => a.inlined).length;
    const imageIdx = content.flatMap((b, i) => (b.type === "image" ? [i] : []));
    if (inlined === 0 || imageIdx.length < inlined) return content;
    const drop = new Set(imageIdx.slice(imageIdx.length - inlined));
    return content.filter((_, i) => !drop.has(i));
}

function trimBoundaryNewlines(content: Content): Content {
    if (typeof content === "string") return content.replace(/^\n+|\n+$/g, "");
    return content.map((b) =>
        b.type === "text" ? { ...b, text: b.text.replace(/^\n+|\n+$/g, "") } : b,
    );
}

function cleanAndProjectText(text: string): { readonly text: string; readonly changed: boolean } {
    // Strip outer hidden and quote tags before projecting bot envelopes so literal
    // tags unescaped from <msg> bodies are never re-stripped as host tags.
    const nonAuthorStripped = stripNonAuthorTags(text);
    const botRes = projectBotMessageText(nonAuthorStripped);
    if (botRes.changed) {
        return { text: botRes.text, changed: true };
    }
    const final = stripEphemeralTagWrappers(nonAuthorStripped);
    return { text: final, changed: final !== text };
}

/**
 * Split stored user content into display text, attachments and agent provenance.
 *
 * Attachments and quote segments are read before stripping; outer hidden tags
 * are removed prior to bot-envelope projection so unescaped message bodies
 * survive intact. Boundary newlines are trimmed only when content changed.
 */
export function viewUserContent(content: Content): UserMessageView {
    const attachments = parseAttachmentsTags(rawText(content));
    const provenance = agentProvenance(content);
    const displayContent = !provenance
        ? content
        : typeof content === "string"
          ? unwrapAgentText(content)
          : content.map((b) => (b.type === "text" ? { ...b, text: unwrapAgentText(b.text) } : b));
    const projection = projectQuotedText(rawText(displayContent), attachments);
    let anyTextChanged = false;
    const stripped: Content =
        typeof displayContent === "string"
            ? (() => {
                  const res = cleanAndProjectText(displayContent);
                  if (res.changed) anyTextChanged = true;
                  return res.text;
              })()
            : displayContent.map((b) => {
                  if (b.type !== "text" || typeof b.text !== "string") return b;
                  const res = cleanAndProjectText(b.text);
                  if (!res.changed) return b;
                  anyTextChanged = true;
                  return { ...b, text: res.text };
              });
    // The send-time tag is appended like the attachments tag, so stripping it
    // leaves a trailing blank run. Trim it, or the echo's text would never
    // equal the trimmed text the client showed optimistically.
    const hasMeta = rawText(content).includes(`<${MESSAGE_META_TAG}`);
    const withoutInlined =
        attachments.length > 0 || hasMeta
            ? dropInlinedAttachmentImages(trimTrailing(stripped), attachments)
            : stripped;
    const visible =
        projection || anyTextChanged ? trimBoundaryNewlines(withoutInlined) : withoutInlined;
    return {
        attachments: projection?.attachments ?? attachments,
        ...(projection ? { userSegments: projection.userSegments } : {}),
        content: visible,
        empty: !projection && attachments.length === 0 && isContentEmptyAfterVisibility(visible),
        ...(provenance ? { agentProvenance: provenance } : {}),
    };
}
