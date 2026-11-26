import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import fg from "fast-glob";
import ignore from "ignore";

/**
 * Safe-default ignore globs shared by the file tools and project-manifest
 * scans. Base list excludes generated / vendored trees the LLM should not
 * read wholesale. `MANIFEST_SAFE_DEFAULT_IGNORES` additionally excludes
 * Rust/Cargo `target/` output — that one is scoped to manifest scanning
 * (a project may legitimately be inspected by a user working in `target/`).
 */
export const BASE_SAFE_DEFAULT_IGNORES: readonly string[] = [
    "**/node_modules/**",
    "**/.git/**",
    "**/dist/**",
    "**/build/**",
    "**/.next/**",
];

export const MANIFEST_SAFE_DEFAULT_IGNORES: readonly string[] = [
    ...BASE_SAFE_DEFAULT_IGNORES,
    "**/target/**",
];

// Tool callers can supply their execution environment's reader; workspace
// discovery can read directly. Only the selected root's .gitignore is used.
type ReadSearchText = (path: string) => Promise<{ ok: true; value: string } | { ok: false }>;

export async function readSearchIgnore(
    root: string,
    readText?: ReadSearchText,
): Promise<string | undefined> {
    const path = join(root, ".gitignore");
    if (!readText) return readFile(path, "utf8").catch(() => undefined);
    const result = await readText(path);
    return result.ok ? result.value : undefined;
}

export function relativeSearchPath(root: string, path: string): string {
    return isAbsolute(path) ? relative(root, path) : path;
}

interface SearchOptions {
    root: string;
    dot?: boolean;
    ignores?: readonly string[];
    readText?: ReadSearchText;
}

function globOptions({
    root,
    dot = false,
    ignores = BASE_SAFE_DEFAULT_IGNORES,
}: SearchOptions): fg.Options {
    return {
        cwd: root,
        dot,
        ignore: [...ignores],
        onlyFiles: true,
        followSymbolicLinks: false,
        suppressErrors: true,
    };
}

async function loadIgnore({
    root,
    readText,
}: SearchOptions): Promise<((path: string) => boolean) | undefined> {
    const rules = await readSearchIgnore(root, readText);
    if (!rules) return undefined;
    const matcher = ignore().add(rules);
    return (path) => {
        const rel = relativeSearchPath(root, path);
        try {
            return matcher.ignores(rel);
        } catch {
            // Keep a match the ignore library cannot evaluate (e.g. another Windows drive).
            return false;
        }
    };
}

export async function listSearchFiles(
    patterns: string | readonly string[],
    options: SearchOptions,
): Promise<string[]> {
    const files = await fg(
        typeof patterns === "string" ? patterns : [...patterns],
        globOptions(options),
    );
    const shouldIgnore = await loadIgnore(options);
    return shouldIgnore ? files.filter((path) => !shouldIgnore(path)) : files;
}

export async function* walkSearchFiles(
    pattern: string,
    options: SearchOptions & { signal?: AbortSignal },
): AsyncGenerator<string> {
    const shouldIgnore = await loadIgnore(options);
    for await (const entry of fg.stream(pattern, globOptions(options))) {
        if (options.signal?.aborted) throw new Error("Operation aborted");
        // fast-glob hands back POSIX separators on every platform, so the path
        // needs no rewriting before it reaches the .gitignore matcher.
        const path = String(entry);
        if (!shouldIgnore?.(path)) yield path;
    }
}
