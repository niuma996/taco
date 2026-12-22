/**
 * Minimal disambiguated suffix naming for workspace paths.
 *
 * Pure browser- and Node-safe module (no `node:*` imports, no `process` global):
 * - Unique basenames stay short (`taco`).
 * - Colliding basenames expand leftward only as far as needed (`work/web`, `personal/web`).
 * - Home-directory prefixes (`homeDir`, `/Users/<name>`, `/home/<name>`) and
 *   Windows drive letters are stripped before expanding so host user prefixes
 *   are never exposed.
 * - Collisions remaining after exhausting safe segments receive deterministic
 *   ` #1`, ` #2`, … suffixes in input order.
 */

export interface DisambiguateWorkspaceNamesOptions {
    /** Optional user home directory to strip before expanding colliding segments. */
    readonly homeDir?: string;
    /**
     * When true, strip leading `/Users/<name>` or `/home/<name>` (as well as
     * `homeDir`) so host user prefixes are never exposed in untrusted channels.
     * Defaults to `false` so desktop UI can distinguish `/Users/alice/work` vs
     * `/Users/bob/work` and keep `/Users/alice` as `alice`.
     */
    readonly stripUserHomePrefix?: boolean;
}

function splitPathSegments(raw: string): string[] {
    return raw
        .trim()
        .split(/[\\/]+/)
        .filter((seg) => seg.length > 0 && seg !== ".");
}

function isDriveSegment(seg: string): boolean {
    return /^[A-Za-z]:$/.test(seg);
}

function segmentEquals(a: string, b: string, caseInsensitive: boolean): boolean {
    return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function safeSegmentPool(
    rawPath: string,
    homeSegs: readonly string[],
    stripUserHomePrefix: boolean,
): string[] {
    const segs = splitPathSegments(rawPath);
    if (segs.length === 0) return ["workspace"];

    const hasDrive = isDriveSegment(segs[0] ?? "");
    const homeHasDrive = isDriveSegment(homeSegs[0] ?? "");
    const caseInsensitive = hasDrive || homeHasDrive || rawPath.includes("\\");

    if (
        homeSegs.length > 0 &&
        segs.length >= homeSegs.length &&
        homeSegs.every((h, idx) => segmentEquals(segs[idx] ?? "", h, caseInsensitive))
    ) {
        const belowHome = segs.slice(homeSegs.length);
        return belowHome.length > 0 ? belowHome : ["workspace"];
    }

    const withoutDrive = hasDrive ? segs.slice(1) : segs;
    if (stripUserHomePrefix || homeSegs.length > 0) {
        const first = (withoutDrive[0] ?? "").toLowerCase();
        // Avoid exposing user-home prefixes such as `/Users/<name>` or `/home/<name>`.
        if ((first === "users" || first === "home") && withoutDrive.length >= 2) {
            const belowUser = withoutDrive.slice(2);
            return belowUser.length > 0 ? belowUser : ["workspace"];
        }
    }

    return withoutDrive.length > 0 ? withoutDrive : ["workspace"];
}

/**
 * Compute minimal unique suffix names for a list of workspace paths while
 * preserving input order.
 */
export function disambiguateWorkspaceNames(
    roots: readonly string[],
    options?: DisambiguateWorkspaceNamesOptions,
): string[] {
    if (roots.length === 0) return [];
    const homeSegs = options?.homeDir ? splitPathSegments(options.homeDir) : [];
    const stripUserHomePrefix = options?.stripUserHomePrefix === true;
    const pools = roots.map((r) => safeSegmentPool(r, homeSegs, stripUserHomePrefix));
    const depths = pools.map(() => 1);

    const candidateAt = (idx: number): string => {
        const pool = pools[idx] ?? ["workspace"];
        const depth = Math.min(depths[idx] ?? 1, pool.length);
        return pool.slice(pool.length - depth).join("/");
    };

    while (true) {
        const groups = new Map<string, number[]>();
        for (let i = 0; i < pools.length; i += 1) {
            const label = candidateAt(i);
            const bucket = groups.get(label);
            if (bucket) bucket.push(i);
            else groups.set(label, [i]);
        }

        let expanded = false;
        for (const indices of groups.values()) {
            if (indices.length <= 1) continue;
            if (!indices.some((idx) => (depths[idx] ?? 1) < (pools[idx]?.length ?? 1))) continue;
            for (const idx of indices) {
                const maxDepth = pools[idx]?.length ?? 1;
                if ((depths[idx] ?? 1) < maxDepth) {
                    depths[idx] = (depths[idx] ?? 1) + 1;
                    expanded = true;
                }
            }
        }
        if (!expanded) break;
    }

    const rawNames = pools.map((_, idx) => candidateAt(idx));
    const finalGroups = new Map<string, number[]>();
    for (let i = 0; i < rawNames.length; i += 1) {
        const label = rawNames[i] ?? "workspace";
        const bucket = finalGroups.get(label);
        if (bucket) bucket.push(i);
        else finalGroups.set(label, [i]);
    }

    const result = [...rawNames];
    // Reserve every non-colliding label so generated `#N` suffixes cannot collide
    // with an existing directory name such as `app #2`.
    const usedNames = new Set<string>();
    for (const [label, indices] of finalGroups.entries()) {
        if (indices.length === 1) usedNames.add(label);
    }
    for (const [label, indices] of finalGroups.entries()) {
        if (indices.length <= 1) continue;
        let suffix = 1;
        for (const idx of indices) {
            let candidate = `${label} #${suffix}`;
            while (usedNames.has(candidate)) {
                suffix += 1;
                candidate = `${label} #${suffix}`;
            }
            usedNames.add(candidate);
            result[idx] = candidate;
            suffix += 1;
        }
    }
    return result;
}

/**
 * Deduplicate exact non-empty paths and return a `path -> displayName` map so
 * callers holding repeated references to the same workspace never cause a
 * workspace to collide with itself.
 */
export function buildWorkspaceNameMap(
    roots: readonly string[],
    options?: DisambiguateWorkspaceNamesOptions,
): Map<string, string> {
    const unique = [...new Set(roots.filter((r) => r.length > 0))];
    const names = disambiguateWorkspaceNames(unique, options);
    return new Map(unique.map((root, idx) => [root, names[idx] ?? root]));
}
