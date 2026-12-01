/**
 * Which tools touch the filesystem, and through which arguments.
 *
 * The single source for the mutation gate's write/read fences, the IM
 * file-tool deny list, the deferred-tool catalog filter and the deferred
 * load-time deny gate. A built-in tool that reads or writes files and is
 * missing here fails open: its write target skips containment and an IM
 * session can reach it. The consistency test in
 * `tests/tools/fileAccess.test.ts` checks every built-in against this table.
 *
 * Built-in declarations are immutable and process-wide: they describe the
 * core tools, which every workspace runs. Extension declarations belong to
 * the workspace that owns the extension, so a resolver supplied by that
 * workspace answers for them — two workspaces may declare the same tool
 * name without either seeing the other's metadata.
 *
 * Keyed by name and kept free of imports, so the gate and the deferred
 * catalog can consult it without loading a tool's implementation.
 */

import type { FileAccess } from "@taco-ai/extension-api";
import type { ImFsToolsVerdict } from "@taco-ai/protocol";

export type { FileAccess } from "@taco-ai/extension-api";

/**
 * Policy signal passed to `isFsToolDenied`:
 * - `false` / `"allow"` / `undefined`: all file tools permitted
 * - `"read-only"`: read tools permitted; write tools and `publishArtifact` denied
 * - `true` / `"deny"`: all file tools denied
 */
export type FsToolsPolicy = boolean | ImFsToolsVerdict | undefined;

const BUILTIN_FILE_ACCESS: Readonly<Record<string, FileAccess>> = {
    read: { reads: [{ key: "path" }] },
    publishArtifact: { reads: [{ key: "path" }] },
    grep: { reads: [{ key: "path" }] },
    glob: { reads: [{ key: "path" }] },
    write: { write: "path" },
    edit: { write: "path" },
    // These names keep the same containment policy when provided by the PDF plugin.
    pdfMerge: { reads: [{ key: "inputs", many: true }], write: "output" },
    pdfSplit: { reads: [{ key: "input" }], write: "outputDir" },
    pdfFill: { reads: [{ key: "input" }], write: "output" },
    pdfFields: { reads: [{ key: "input" }] },
};

/**
 * The extension declarations that apply inside one workspace.
 *
 * Answers for the tool that owns the name in that workspace: an extension
 * tool registered by the workspace's own extensions, or a deferred candidate
 * that survived the name collisions. A candidate that lost its name is
 * absent, so its declaration never reaches another tool's metadata.
 */
export type ResolveExtensionFileAccess = (toolName: string) => FileAccess | undefined;

/** The built-in tools that read or write files. */
export function getBuiltinFileAccessToolNames(): readonly string[] {
    return Object.keys(BUILTIN_FILE_ACCESS);
}

/**
 * The file-access declarations of one workspace.
 *
 * Two kinds of extension tool can carry a declaration: a resident tool the
 * workspace installs, and a deferred candidate it may load later. The two
 * are kept apart because a name collision decides the owner: a resident tool
 * wins over a candidate of the same name, and a candidate that lost its name
 * (to a builtin or an MCP candidate) is dropped from the table entirely, so
 * it never changes the metadata of the tool that won.
 *
 * A workspace owns one of these. Nothing here is shared between workspaces,
 * so two workspaces may declare the same tool name with different metadata.
 */
export class WorkspaceFileAccess {
    /** Names owned by a resident tool; a candidate never shadows them. */
    private readonly residentNames = new Set<string>();
    /** The declaration of the extension resident tool owning a name. */
    private readonly residentAccess = new Map<string, FileAccess | undefined>();
    /** The declaration of the surviving extension candidate owning a name. */
    private readonly candidateAccess = new Map<string, FileAccess | undefined>();

    /**
     * Record the names installed as resident tools.
     *
     * Additive: the workspace declares the tools it installs, and a session
     * adds the tools it installs on top. A candidate of one of these names
     * can never be loaded, so its declaration must not reach the winner.
     */
    addResidentNames(names: Iterable<string>): void {
        for (const name of names) this.residentNames.add(name);
    }

    /** The extension that declared the current metadata of a resident name. */
    private readonly residentOwners = new Map<string, string>();

    /**
     * Record the declaration of an extension resident tool.
     *
     * `owner` is the extension that made the declaration: only that
     * extension may withdraw it later, so a same-named registration from
     * another extension cannot erase safety metadata it did not create.
     */
    setResidentAccess(name: string, access: FileAccess, owner: string): void {
        this.residentAccess.set(name, access);
        this.residentOwners.set(name, owner);
    }

    /** Withdraw a declaration its owner made. */
    withdrawResidentAccess(name: string, owner: string): void {
        if (this.residentOwners.get(name) !== owner) return;
        this.residentAccess.delete(name);
        this.residentOwners.delete(name);
    }

    /** Record the declaration of a surviving extension candidate. */
    setCandidateAccess(name: string, access: FileAccess | undefined): void {
        this.candidateAccess.set(name, access);
    }

    /** Forget a candidate that lost its name to a later discovery. */
    removeCandidate(name: string): void {
        this.candidateAccess.delete(name);
    }

    /** The declaration of the extension tool owning a name, if any. */
    resolve(name: string): FileAccess | undefined {
        if (this.residentNames.has(name)) return this.residentAccess.get(name);
        return this.candidateAccess.get(name);
    }

    /** The resolver form of {@link resolve}. */
    readonly resolver: ResolveExtensionFileAccess = (name) => this.resolve(name);
}

/**
 * The file access of a tool, or undefined when it touches no file.
 *
 * A reserved built-in name always resolves to its built-in declaration: an
 * extension may replace a built-in tool's implementation, never its safety
 * metadata.
 */
export function fileAccessOf(
    toolName: string,
    resolveExtension?: ResolveExtensionFileAccess,
): FileAccess | undefined {
    if (Object.hasOwn(BUILTIN_FILE_ACCESS, toolName)) return BUILTIN_FILE_ACCESS[toolName];
    return resolveExtension?.(toolName);
}

/**
 * Whether a tool name is a built-in or extension file tool the session's
 * policy denies. The same declarations that feed the mutation gate and the
 * resident-set IM filter decide here, so the deferred catalog, `restoreTools`,
 * `addTools` and the attach-time allowlist prune all agree on what "denied"
 * means. A name outside the table (an MCP tool) is never denied by this
 * judgment, and anything but a deny verdict denies nothing.
 */
export function isFsToolDenied(
    toolName: string,
    fsToolsPolicy: FsToolsPolicy,
    resolveExtension?: ResolveExtensionFileAccess,
): boolean {
    if (!fsToolsPolicy || fsToolsPolicy === "allow") return false;
    const access = fileAccessOf(toolName, resolveExtension);
    if (access === undefined) return false;
    if (fsToolsPolicy === "read-only") {
        return access.write !== undefined || toolName === "publishArtifact";
    }
    return true;
}

/**
 * Paths a call reads, per the declaration. Undefined when the tool takes no
 * read path; empty when it does but this call named none.
 */
export function readPathsOf(
    toolName: string,
    input: Record<string, unknown>,
    resolveExtension?: ResolveExtensionFileAccess,
): readonly string[] | undefined {
    const reads = fileAccessOf(toolName, resolveExtension)?.reads;
    if (!reads) return undefined;
    const paths: string[] = [];
    for (const arg of reads) {
        const raw = input[arg.key];
        const values = arg.many ? (Array.isArray(raw) ? raw : []) : [raw];
        for (const value of values) {
            if (typeof value === "string" && value.trim() !== "") paths.push(value);
        }
    }
    return paths;
}
