/**
 * YAML 1.2 frontmatter parser/serializer built on the `yaml` package
 * (the same parser used by pi runtime).
 */

import { parse, stringify } from "yaml";

const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Parse a YAML 1.2 mapping into a plain record; non-mapping values yield `{}`. */
export function parseYamlRecord(source: string): Record<string, unknown> {
    const parsed = parse(source);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
}

/**
 * Split a markdown document into YAML 1.2 frontmatter and body.
 * Returns `{ data: {}, content }` when no leading `---` fence is present.
 */
export function parseFrontmatter(raw: string): {
    data: Record<string, unknown>;
    content: string;
} {
    const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
    const match = FRONTMATTER_RE.exec(text);
    if (!match) {
        return { data: {}, content: text };
    }
    const header = match[1];
    return {
        data: header === undefined ? {} : parseYamlRecord(header),
        content: text.slice(match[0].length),
    };
}

/** Render YAML 1.2 frontmatter and body into a markdown document. */
export function stringifyFrontmatter(
    content: string,
    data: Record<string, unknown>,
    options?: { singleQuote?: boolean },
): string {
    const suffix = content.length === 0 || content.endsWith("\n") ? content : `${content}\n`;
    if (Object.keys(data).length === 0) {
        return `---\n---\n${suffix}`;
    }
    const yaml = stringify(data, {
        lineWidth: 0,
        ...(options?.singleQuote ? { singleQuote: true } : {}),
    }).trimEnd();
    return `---\n${yaml}\n---\n${suffix}`;
}
