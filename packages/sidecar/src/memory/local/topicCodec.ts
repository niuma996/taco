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

/** Encode a topic as versioned YAML 1.2. Only files carrying the codec parse back. */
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
    // Under YAML 1.2 an ISO timestamp is an unquoted scalar and a single-line
    // JSON array is a flow sequence, so both fields round-trip through the
    // YAML parser unchanged.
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
    let data: Record<string, unknown>;
    try {
        data = parseYamlRecord(header);
    } catch {
        // Neither a corrupt marked file nor a file that is not YAML at all
        // describes a topic; both are skipped.
        return null;
    }
    // The codec key is what tells a topic file apart from any other markdown
    // that happens to sit in the topic directory. An unmarked file is skipped.
    if (data.topicCodec !== 1) return null;
    const text = (key: string): string => {
        const value = data[key];
        return typeof value === "string" ? value : value instanceof Date ? value.toISOString() : "";
    };
    const type = text("type");
    if (!(MEMORY_ENTRY_TYPES as readonly string[]).includes(type)) return null;
    const createdAt = text("createdAt");
    const archivedAt = text("archivedAt");
    const sources = parseSources(data.sources);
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
function parseSources(values: unknown): NonNullable<MemoryEntry["sources"]> {
    if (!Array.isArray(values)) return [];
    const sources: NonNullable<MemoryEntry["sources"]>[number][] = [];
    for (const value of values) {
        if (value === null || typeof value !== "object") continue;
        const { via, explicitlyRequested } = value;
        const scalarText = (candidate: unknown): string | undefined => {
            if (candidate instanceof Date) return candidate.toISOString();
            if (typeof candidate === "string") return candidate;
            if (typeof candidate === "number" && Number.isFinite(candidate)) {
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
        const recordedAt = new Date(rawRecordedAt).toISOString();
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
