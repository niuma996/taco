/**
 * What a client is shown for a stored user message.
 *
 * The stored message carries the hidden `attachments` tag so the model knows
 * the files exist. A client must not receive that tag: it would put paths in
 * the user's own bubble, and the client matches its optimistic bubble to the
 * server echo by text, so the echo's text has to be the text the user typed.
 *
 * `viewUserContent` is the one place that rule lives. Live push, history
 * replay and snapshots all call it, so they cannot disagree.
 */

import type {
    AgentMessageProvenance,
    MessageAttachment,
    ProtocolContentBlock,
    UserMessageSegment,
} from "@taco-ai/protocol";

import type { ImageContent, TextContent } from "../runtime/pi/types.ts";
import { findBalancedTagsSkippingFences } from "../tags/fenceAware.ts";
import { applyTuiVisibilityToContent, isContentEmptyAfterVisibility } from "../tags/index.ts";
import { MESSAGE_META_TAG } from "../tags/messageMeta.ts";
import { stripHiddenTagsInMarkdown } from "../tags/policy/visibility.ts";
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
 * For a vision model, an image attachment is also inlined as an image block
 * (see composePrompt), appended after any images the client sent itself. The
 * chip already shows that file, so the inlined copy is dropped from the view;
 * left in, it would render twice and the echo would no longer match the
 * optimistic bubble, which has no inline images.
 *
 * The tag says how many were inlined (`inlined="1"`), so exactly that many
 * trailing image blocks are dropped. A client-sent image is never mistaken
 * for one, whatever the model could see.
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

/**
 * Split stored user content into display text, attachments and agent provenance.
 *
 * Attachments are read from the unstripped text, then the usual visibility
 * pass removes the tag along with every other hidden tag. Trimming only
 * happens when a tag was present, so ordinary human input is
 * returned exactly as the existing visibility pass shapes it.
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
    // The visibility pass only rewrites text blocks, so it keeps pi's narrower
    // block union; a user message never carries anything but text and images.
    const stripped = applyTuiVisibilityToContent(
        displayContent as string | (TextContent | ImageContent)[],
    );
    // The send-time tag is appended like the attachments tag, so stripping it
    // leaves a trailing blank run. Trim it, or the echo's text would never
    // equal the trimmed text the client showed optimistically.
    const hasMeta = rawText(content).includes(`<${MESSAGE_META_TAG}`);
    const withoutInlined =
        attachments.length > 0 || hasMeta
            ? dropInlinedAttachmentImages(trimTrailing(stripped), attachments)
            : stripped;
    const visible = projection ? trimBoundaryNewlines(withoutInlined) : withoutInlined;
    return {
        attachments: projection?.attachments ?? attachments,
        ...(projection ? { userSegments: projection.userSegments } : {}),
        content: visible,
        empty: !projection && attachments.length === 0 && isContentEmptyAfterVisibility(visible),
        ...(provenance ? { agentProvenance: provenance } : {}),
    };
}
