/**
 * Shared XML tag rendering primitives used by both static system-prompt
 * builders (`prompts/`) and dynamic context-tag hooks (`tags/`).
 *
 * Kept dependency-free so `prompts/` does not pull in runtime tag policies.
 */

/** Keep untrusted text from creating or closing context tags. */
export function escapeTagText(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** XML attribute value escaping. */
export function escapeAttr(value: string): string {
    return escapeTagText(value).replace(/"/g, "&quot;");
}

/** Full XML entity escaping (attributes and text nodes including single quotes). */
export function escapeXml(value: string): string {
    return escapeAttr(value).replace(/'/g, "&apos;");
}

/**
 * Wrap `content` in an XML tag pair.
 * @example tagWrap("request", "How do I reverse a linked list?")
 * // => `<request>\nHow do I reverse a linked list?\n</request>`
 */
export function tagWrap<N extends string>(
    name: N,
    content: string,
    attrs?: Readonly<Record<string, string>>,
): string {
    const attrStr =
        attrs && Object.keys(attrs).length > 0
            ? ` ${Object.entries(attrs)
                  .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
                  .join(" ")}`
            : "";
    return `<${name}${attrStr}>\n${content}\n</${name}>`;
}

/**
 * Render an XML tag section, returning `""` when `content` is empty/whitespace
 * and no attributes are supplied. Prevents emitting bare empty tags in prompts.
 */
export function renderTagSection<N extends string>(
    name: N,
    content: string,
    attrs?: Readonly<Record<string, string>>,
): string {
    const hasAttrs = attrs !== undefined && Object.keys(attrs).length > 0;
    if (content.trim().length === 0 && !hasAttrs) return "";
    return tagWrap(name, content, attrs);
}

/** `&amp;` etc. back to characters; the inverse of `escapeAttr`. */
export function unescapeTagValue(value: string): string {
    return value
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
}
