/**
 * Skill frontmatter — the fields the editor reads back out of a SKILL.md.
 *
 * The editor needs the runtime-only keys (`runAs`, `inlineOnly`,
 * `allowedTools`, `model`, `whenToUse`) to prefill its form, and
 * `skills.content` returns the raw file. A full YAML parser is not worth a
 * dependency here: the loader accepts arbitrary YAML, but the editor only
 * has to round-trip the keys it writes.
 *
 * The parse is deliberately forgiving — a hand-written skill with a value
 * this reader does not understand keeps its value on disk, because the
 * editor writes only the fields it parsed.
 */

/** The runtime keys the editor edits. */
export interface SkillFrontmatterFields {
    name?: string;
    description?: string;
    whenToUse?: string;
    runAs?: "inline" | "subagent";
    inlineOnly?: boolean;
    allowedTools?: string[];
    model?: string;
}

/**
 * Split a SKILL.md into its frontmatter fields and its body.
 *
 * A file without frontmatter yields an empty field set and the whole file as
 * the body — the same shape `stripFrontmatter` produces.
 */
export function parseSkillFrontmatter(content: string): {
    frontmatter: SkillFrontmatterFields;
    body: string;
} {
    const opening = /^\s*---[ \t]*\r?\n/.exec(content);
    if (!opening) return { frontmatter: {}, body: content };
    const rest = content.slice(opening[0].length);
    const closing = /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(rest);
    if (!closing) return { frontmatter: {}, body: content };
    const afterFence = rest.indexOf("\n", closing.index + closing[0].length);
    const yaml = rest.slice(0, closing.index);
    const body = afterFence === -1 ? "" : rest.slice(afterFence + 1).replace(/^\s*\r?\n/, "");
    return { frontmatter: parseFields(yaml), body };
}

function parseFields(yaml: string): SkillFrontmatterFields {
    const fields: SkillFrontmatterFields = {};
    for (const line of yaml.split(/\r?\n/)) {
        const match = /^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line);
        if (!match) continue;
        const key = match[1];
        const raw = match[2].trim();
        switch (key) {
            case "name":
                fields.name = unquote(raw);
                break;
            case "description":
                fields.description = unquote(raw);
                break;
            case "whenToUse":
                fields.whenToUse = unquote(raw);
                break;
            case "model":
                fields.model = unquote(raw);
                break;
            case "runAs":
                if (raw === "inline" || raw === "subagent") fields.runAs = raw;
                break;
            case "inlineOnly":
                if (raw === "true") fields.inlineOnly = true;
                break;
            case "allowedTools": {
                const tools = parseList(raw);
                if (tools !== undefined) fields.allowedTools = tools;
                break;
            }
            default:
                break;
        }
    }
    return fields;
}

/** Strip the quotes a YAML scalar may carry. */
function unquote(raw: string): string {
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
        return raw.slice(1, -1).replace(/\\"/g, '"');
    }
    if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
        return raw.slice(1, -1).replace(/''/g, "'");
    }
    return raw;
}

/**
 * Parse a YAML flow sequence of quoted strings.
 *
 * The editor writes exactly this shape, so a block sequence (`- item` on its
 * own line) is not read back — an existing skill's tool list is preserved by
 * the server's own parse, and the editor only offers the shorthand it wrote.
 */
function parseList(raw: string): string[] | undefined {
    if (!raw.startsWith("[")) return undefined;
    if (!raw.endsWith("]")) return undefined;
    const inner = raw.slice(1, -1).trim();
    if (inner === "") return [];
    return inner
        .split(",")
        .map((item) => unquote(item.trim()))
        .filter((item) => item !== "");
}
