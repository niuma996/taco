import { stringify } from "yaml";
import { parseYamlRecord } from "../../lib/frontmatter.ts";
import {
    MEMORY_ENTRY_TYPES,
    type MemoryEntry,
    type MemoryEntryType,
    unionMemorySources,
} from "../types.ts";

type TopicFrontmatter = Omit<MemoryEntry, "id" | "content" | "workspaceId" | "createdAt"> & {
    createdAt?: string;
};

/** Keep topic names and relevance descriptions on one line. */
export function frontmatterValue(value: string): string {
    return value.replace(/[\r\n]+/g, " ").trim();
}

/** Encode new topics as versioned YAML 1.2; unmarked files retain literal legacy semantics. */
export function buildTopicFile(entry: MemoryEntry): string {
    if (!entry.name.trim()) throw new Error("memory topic name must not be blank");
    const frontmatter: Record<string, unknown> = {
        topicCodec: 1,
        name: frontmatterValue(entry.name),
        description: frontmatterValue(entry.description),
        type: entry.type,
        createdAt: entry.createdAt,
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        ...(entry.archivedAt ? { archivedAt: entry.archivedAt } : {}),
        ...(entry.explicitlyRequested === undefined
            ? {}
            : { explicitlyRequested: entry.explicitlyRequested }),
    };
    // Keep fields consumed by pre-codec Taco releases in their old form during
    // rollback: Date.parse(createdAt) and JSON.parse(sources) must still work.
    // Under YAML 1.2, ISO timestamps are unquoted scalars, and single-line JSON
    // arrays are valid YAML flow sequences.
    const yamlLines = stringify(frontmatter, { singleQuote: true, lineWidth: 0 })
        .trimEnd()
        .split("\n");
    if (entry.sources?.length) {
        yamlLines.push(`sources: ${JSON.stringify(unionMemorySources(entry.sources))}`);
    }
    const body = entry.content.trim();
    return body
        ? `---\n${yamlLines.join("\n")}\n---\n\n${body}\n`
        : `---\n${yamlLines.join("\n")}\n---\n\n`;
}

function parseTopic(raw: string): { frontmatter: TopicFrontmatter; content: string } | null {
    const match = raw.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]*)$/);
    if (!match) return null;
    const header = match[1];
    let data: Record<string, unknown> = {};
    try {
        data = parseYamlRecord(header);
    } catch {
        // Reject malformed marked files; unmarked legacy headers need not be YAML.
        // A failed parse cannot distinguish a corrupt marked document from a
        // legacy literal, so inspect only a possible top-level codec key.
        const keys = header.matchAll(/^((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|topicCodec))[\t ]*:/gm);
        for (const [, key] of keys) {
            try {
                if (Object.hasOwn(parseYamlRecord(`${key}: null`), "topicCodec")) return null;
            } catch {
                // A malformed key cannot identify the versioned codec.
            }
        }
    }
    // YAML resolves quoted/escaped marker keys. Parsing success alone must not
    // change unmarked legacy literals such as A # B, 'quoted', true or dates.
    const marked = data && Object.hasOwn(data, "topicCodec");
    if (marked) {
        if (data.topicCodec !== 1) return null;
    } else {
        const get = (key: string): string =>
            header.match(new RegExp(`^${key}:[\\t ]*([^\\r\\n]*)$`, "m"))?.[1]?.trim() ?? "";
        data = Object.fromEntries(
            ["name", "description", "type", "createdAt", "updatedAt", "archivedAt"].map((key) => [
                key,
                get(key),
            ]),
        );
        const explicit = get("explicitlyRequested");
        data.explicitlyRequested =
            explicit === "true" ? true : explicit === "false" ? false : undefined;
        try {
            data.sources = JSON.parse(get("sources"));
        } catch {
            // Legacy provenance is best-effort, independently of the topic.
        }
    }
    const text = (key: string): string => {
        const value = data[key];
        return typeof value === "string" ? value : value instanceof Date ? value.toISOString() : "";
    };
    const type = text("type");
    if (!(MEMORY_ENTRY_TYPES as readonly string[]).includes(type)) return null;
    const createdAt = text("createdAt");
    const archivedAt = text("archivedAt");
    const sources = parseSources(data.sources, marked);
    return {
        content: match[2].trim(),
        frontmatter: {
            name: text("name"),
            description: text("description"),
            type: type as MemoryEntryType,
            ...(createdAt ? { createdAt } : {}),
            updatedAt: text("updatedAt") || undefined,
            ...(archivedAt ? { archivedAt } : {}),
            ...(typeof data.explicitlyRequested === "boolean"
                ? { explicitlyRequested: data.explicitlyRequested }
                : {}),
            ...(sources.length ? { sources } : {}),
        },
    };
}

/** Parse topic metadata without filesystem identity or timestamp fallbacks. */
export function parseTopicFrontmatter(raw: string): TopicFrontmatter | null {
    return parseTopic(raw)?.frontmatter ?? null;
}

/** Decode active and archived files with identity and mtime supplied by the caller. */
export function decodeTopic(
    raw: string,
    metadata: Pick<MemoryEntry, "id" | "createdAt" | "workspaceId">,
): MemoryEntry | null {
    const parsed = parseTopic(raw);
    return parsed ? { ...metadata, ...parsed.frontmatter, content: parsed.content } : null;
}

/** Corrupt provenance must not hide an otherwise readable memory. */
function parseSources(values: unknown, marked: boolean): NonNullable<MemoryEntry["sources"]> {
    if (!Array.isArray(values)) return [];
    const sources: NonNullable<MemoryEntry["sources"]>[number][] = [];
    for (const value of values) {
        if (value === null || typeof value !== "object") continue;
        const { via, explicitlyRequested } = value;
        const scalarText = (candidate: unknown): string | undefined => {
            if (candidate instanceof Date) return candidate.toISOString();
            if (typeof candidate === "string") return candidate;
            if (marked && typeof candidate === "number" && Number.isFinite(candidate)) {
                return String(candidate);
            }
            return undefined;
        };
        const sessionId = scalarText(value.sessionId);
        const rawRecordedAt =
            value.recordedAt instanceof Date ? value.recordedAt.toISOString() : value.recordedAt;
        const entryId = value.entryId === undefined ? undefined : scalarText(value.entryId);
        if (
            typeof sessionId !== "string" ||
            !sessionId.trim() ||
            typeof rawRecordedAt !== "string" ||
            !Number.isFinite(Date.parse(rawRecordedAt)) ||
            (via !== "auto" && via !== "tool") ||
            (value.entryId !== undefined && (typeof entryId !== "string" || !entryId.trim())) ||
            (explicitlyRequested !== undefined && typeof explicitlyRequested !== "boolean")
        )
            continue;
        const recordedAt = marked ? new Date(rawRecordedAt).toISOString() : rawRecordedAt;
        sources.push({
            sessionId,
            recordedAt,
            via,
            ...(entryId === undefined ? {} : { entryId }),
            ...(explicitlyRequested === undefined ? {} : { explicitlyRequested }),
        });
    }
    return unionMemorySources(sources);
}
