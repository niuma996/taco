/**
 * Persistent store for workspace directory associations.
 *
 * A workspace's tool permissions are rooted at its own cwd plus any associated
 * directories the user granted. Lives at `$TACO_HOME/workspace-associations.json`
 * — a sidecar-owned file every client (desktop, CLI, scheduler) reads.
 *
 * Three scopes: `workspace` — one filesystem workspace or IM conversation;
 * `peer` — every conversation under one channel/peer directory; `channel` —
 * every conversation on one IM channel. Separate namespaces prevent ids that
 * happen to look like paths from colliding.
 *
 * Reads are uncached: several servers share this file, so a cache would serve
 * a stale set. The file holds paths, not secrets, but it is written 0600.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
    WorkspaceAssociationEntry,
    WorkspaceAssociationGrants,
    WorkspaceAssociationKey,
    WorkspaceAssociationResolution,
    WorkspaceAssociationScope,
    WorkspaceAssociationWrite,
    WorkspaceId,
} from "@taco-ai/protocol";
import {
    BOT_CWD_PREFIX,
    ErrorCodes,
    IM_CWD_PREFIX,
    makeImPeerAssociationId,
    parseImCwd,
} from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { createLogger } from "../lib/logger.ts";
import {
    checkGrantRootSafety,
    isSameOrInside,
    realpathBestEffort,
} from "../permissions/grantRootSafety.ts";
import { writeTextAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";

const log = createLogger("workspace:associations");

/** On-disk schema version. Bumped when the document shape changes. */
const ASSOCIATIONS_DOCUMENT_VERSION = 4;
/** A crashed writer must not leave every later association write blocked. */
const ASSOCIATIONS_LOCK_STALE_MS = 60_000;
const ASSOCIATIONS_LOCK_RETRY_MS = 10;

/** The document's three scope buckets. */
const BUCKET_NAMES = ["workspaces", "channels", "peers"] as const;
type BucketName = (typeof BUCKET_NAMES)[number];

export interface WorkspaceAssociationsDocument {
    version?: number;
    /** Workspace-scope sets, keyed by workspace id (cwd path or `im://` URL). */
    workspaces?: Record<string, WorkspaceAssociationEntry[]>;
    /** Channel-scope sets, keyed by channel id. */
    channels?: Record<string, WorkspaceAssociationEntry[]>;
    /** Peer-scope sets, keyed by channel/peer directory. */
    peers?: Record<string, WorkspaceAssociationEntry[]>;
}

/**
 * The effective association set of one key or workspace.
 *
 * Re-exported from the protocol: the shape is part of the wire contract,
 * and the desktop resolves the same fields.
 */
export type { WorkspaceAssociationResolution, WorkspaceAssociationWrite };

export function workspaceAssociationsPath(home: string = tacoHome()): string {
    return path.join(home, "workspace-associations.json");
}

/**
 * Why a candidate root was refused.
 *
 * The message reaches the desktop verbatim, so it names the offending path
 * and the rule that rejected it — the user is looking at a permission grant
 * they tried to make and need to know which constraint blocked it.
 */
import { DomainError } from "../lib/domainError.ts";

export class AssociationValidationError extends DomainError {
    constructor(
        message: string,
        readonly path: string,
    ) {
        super(ErrorCodes.InvalidParams, message);
    }
}

export interface AssociationStoreOptions {
    /** Overrides the document location. Tests point this at a temp dir. */
    readonly home?: string;
}

/**
 * Normalize a storage key to a stable form.
 *
 * A workspace-scope key is a filesystem path, so it is resolved — the same
 * directory reached by a different spelling must be one entry. An IM
 * workspace's key is its `im://` URL, which must not be run through
 * `path.resolve`.
 *
 * Channel and peer keys are stable ids, not paths, so they are left alone.
 */
function normalizeAssociationKey(key: WorkspaceAssociationKey): string {
    if (key.scope === "channel" || key.scope === "peer") return key.id;
    if (key.id.startsWith(IM_CWD_PREFIX) || key.id.startsWith(BOT_CWD_PREFIX)) return key.id;
    return path.resolve(key.id);
}

/**
 * Whether a workspace's effective association set can change when the given
 * key's set changes — the push fan-out predicate.
 *
 * Registry keys carry the client's spelling of a directory, association
 * keys the writer's; the same directory spelled differently must still fan
 * out. The wire payload keeps the caller's raw key either way — matching
 * happens here, on normalized forms.
 */
export function associationAffectsWorkspace(cwd: string, key: WorkspaceAssociationKey): boolean {
    if (key.scope === "workspace") {
        return (
            normalizeAssociationKey({ scope: "workspace", id: cwd }) ===
            normalizeAssociationKey(key)
        );
    }
    // Peer/channel scopes only apply to IM conversations. A filesystem cwd is
    // not a routing key, so it has neither a peer nor a channel to inherit.
    if (!cwd.startsWith(IM_CWD_PREFIX)) return false;
    const route = parseImCwd(cwd);
    if (!route) return false;
    if (key.scope === "channel") return route.channelId === key.id;
    return makeImPeerAssociationId(route.channelId, route.peerId) === key.id;
}

function bucketName(scope: WorkspaceAssociationScope): BucketName {
    if (scope === "channel") return "channels";
    if (scope === "peer") return "peers";
    return "workspaces";
}

/**
 * The bucket of one scope, or undefined when the document's is not a bucket.
 *
 * A hand-edited file can hold anything under a scope name; a bucket that is
 * not a record of sets carries no associations and is never copied forward.
 */
function bucketOf(
    doc: WorkspaceAssociationsDocument,
    name: BucketName,
): Record<string, WorkspaceAssociationEntry[]> | undefined {
    const value: unknown = doc[name];
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as Record<string, WorkspaceAssociationEntry[]>;
}

function associationBucket(
    doc: WorkspaceAssociationsDocument,
    scope: WorkspaceAssociationScope,
): Record<string, WorkspaceAssociationEntry[]> | undefined {
    return bucketOf(doc, bucketName(scope));
}

/**
 * The grants of one entry.
 *
 * A corrupt grants value fails closed: an unparsable entry is treated as
 * "not granted" rather than "granted everything".
 */
function grantsOf(raw: unknown): WorkspaceAssociationGrants | undefined {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const source = raw as { agents?: unknown; skills?: unknown };
    const grants: WorkspaceAssociationGrants = {};
    if (source.agents === true) grants.agents = true;
    if (source.skills === true) grants.skills = true;
    return hasGrants(grants) ? grants : undefined;
}

/** Whether a root carries any grant at all. */
function hasGrants(grants: WorkspaceAssociationGrants): boolean {
    return grants.agents === true || grants.skills === true;
}

/** One entry read off disk, or undefined when the value is not an entry. */
function entryOf(raw: unknown): WorkspaceAssociationEntry | undefined {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const source = raw as { path?: unknown; grants?: unknown };
    if (typeof source.path !== "string" || source.path.length === 0) return undefined;
    const grants = grantsOf(source.grants);
    return grants ? { path: source.path, grants } : { path: source.path };
}

/**
 * The entries stored at one key.
 *
 * A bucket value that is not a list of entries yields none: a bare string
 * array is not a set of roots and is never converted into one. An empty list
 * is stored as "no entry" (see `set`), so it falls back like a missing key.
 */
function entriesAt(
    bucket: Record<string, WorkspaceAssociationEntry[]> | undefined,
    id: string,
): WorkspaceAssociationEntry[] | undefined {
    const value = bucket?.[id];
    if (!Array.isArray(value)) return undefined;
    const entries = value
        .map((raw) => entryOf(raw))
        .filter((entry): entry is WorkspaceAssociationEntry => entry !== undefined);
    return entries.length > 0 ? entries : undefined;
}

/** The bare path list of an entry set, in order. */
function rootsOf(entries: readonly WorkspaceAssociationEntry[]): string[] {
    return entries.map((entry) => entry.path);
}

/**
 * Read / write the associated-directory sets.
 *
 * The instance holds no cached state: every method reads the document from
 * disk. Writes are serialized through a promise chain so two concurrent
 * `set` calls cannot interleave their read-modify-write.
 */
export class WorkspaceAssociationStore {
    private readonly filePath: string;
    /** Serializes writes; a rejected write must not poison the chain. */
    private readonly writes = new SerialChain();
    /** A refused file is reported once; later reads stay silent. */
    private refusalWarned = false;

    constructor(options: AssociationStoreOptions = {}) {
        this.filePath = workspaceAssociationsPath(options.home);
    }

    /**
     * The set stored at one key. Empty when the key has no entry.
     *
     * An explicitly empty set is indistinguishable from an absent one here —
     * the caller that needs the difference asks `resolve` for the source.
     */
    get(key: WorkspaceAssociationKey): WorkspaceAssociationResolution {
        const { doc } = this.load();
        const bucket = associationBucket(doc, key.scope);
        const entries = entriesAt(bucket, normalizeAssociationKey(key));
        if (!entries) return { roots: [], entries: [] };
        return { roots: rootsOf(entries), entries };
    }

    /** Return all local (non-virtual) workspace keys recorded in the store. */
    listLocalWorkspaceKeys(): string[] {
        const { doc } = this.load();
        const keys = Object.keys(bucketOf(doc, "workspaces") ?? {});
        return keys.filter(
            (key) =>
                !key.startsWith(IM_CWD_PREFIX) &&
                !key.startsWith(BOT_CWD_PREFIX) &&
                path.isAbsolute(key),
        );
    }

    /**
     * The effective set for a workspace, after the scope fallback.
     *
     * A conversation's own entry wins when it exists. Otherwise its peer
     * directory applies, then the channel default. This lets a channel-wide
     * grant cover future peers while one peer can set its own directories.
     *
     * The winning level supplies the paths AND their grants — the levels
     * below are not consulted. A conversation with its own entry does not
     * inherit the channel's directories, so it cannot inherit their grants
     * either; merging the levels would turn the whole-list save into a
     * per-path deny list, which is a different model than the store's.
     * An empty set is stored as "no entry" (see `set`), so it falls back
     * rather than denying: saving an empty list for one conversation means
     * "this conversation has no associations of its own", not "this
     * conversation may reach nothing".
     *
     * Filesystem workspaces have no channel to fall back to: their cwd is not
     * a routing key, so there is nothing to inherit.
     */
    resolve(workspace: WorkspaceId): WorkspaceAssociationResolution {
        const id = normalizeAssociationKey({ scope: "workspace", id: workspace });
        const own: WorkspaceAssociationKey = { scope: "workspace", id };
        const { doc } = this.load();
        const ownEntries = entriesAt(bucketOf(doc, "workspaces"), id);
        if (ownEntries) {
            return { roots: rootsOf(ownEntries), entries: ownEntries, source: own };
        }
        if (workspace.startsWith(IM_CWD_PREFIX)) {
            const route = parseImCwd(workspace);
            if (route) {
                const peerKey: WorkspaceAssociationKey = {
                    scope: "peer",
                    id: makeImPeerAssociationId(route.channelId, route.peerId),
                };
                const peerEntries = entriesAt(bucketOf(doc, "peers"), peerKey.id);
                if (peerEntries) {
                    return {
                        roots: rootsOf(peerEntries),
                        entries: peerEntries,
                        source: peerKey,
                    };
                }
                const channelEntries = entriesAt(bucketOf(doc, "channels"), route.channelId);
                if (channelEntries) {
                    return {
                        roots: rootsOf(channelEntries),
                        entries: channelEntries,
                        source: { scope: "channel", id: route.channelId },
                    };
                }
            }
        }
        return { roots: [], entries: [] };
    }

    /**
     * Replace the set stored at one key.
     *
     * The whole set is replaced — the caller sends the list it wants, so a
     * partial update would need a read-modify-write whose result could be
     * stale by the time it lands. An empty list removes the entry rather
     * than storing an empty one, so the channel fallback resumes to apply.
     *
     * A file that is not a current document is never rewritten: writing over
     * it would drop every other association it holds. The write fails
     * instead, and the file stays as it is.
     */
    async set(
        key: WorkspaceAssociationKey,
        write: WorkspaceAssociationWrite,
    ): Promise<WorkspaceAssociationResolution> {
        const prepared = await this.writes.run(async () => {
            const release = await this.acquireFileLock();
            try {
                const prepared = this.prepare(key, write);
                // The lock must cover the read as well as the write. Separate
                // store instances are used by daemon connections, so a lock
                // only around persist() would still allow stale read-modify-
                // writes to discard another connection's entry.
                const { doc, refused } = this.load();
                if (refused) {
                    throw new AssociationValidationError(
                        "the workspace associations file is a pre-3.0 document and was not modified; move it aside and add the directories again",
                        this.filePath,
                    );
                }
                const bucket = bucketName(key.scope);
                const next: WorkspaceAssociationsDocument = {
                    version: ASSOCIATIONS_DOCUMENT_VERSION,
                };
                for (const name of BUCKET_NAMES) {
                    const value = bucketOf(doc, name);
                    if (value) next[name] = { ...value };
                }
                const entries = { ...(next[bucket] ?? {}) };
                const id = normalizeAssociationKey(key);
                if (prepared.entries.length === 0) delete entries[id];
                else entries[id] = prepared.entries;
                next[bucket] = entries;
                await this.persist(next);
                return prepared;
            } finally {
                await release();
            }
        });
        return { roots: prepared.roots, entries: prepared.entries };
    }

    /**
     * Normalize a write into the entries to store.
     *
     * Preparation runs under the same inter-process lock as the document
     * read-modify-write, so a root the rules reject never reaches the file.
     */
    private prepare(
        key: WorkspaceAssociationKey,
        write: WorkspaceAssociationWrite,
    ): {
        roots: string[];
        entries: WorkspaceAssociationEntry[];
    } {
        const entries: WorkspaceAssociationEntry[] = [];
        const roots: string[] = [];
        const seen = new Set<string>();
        for (const entry of write.entries) {
            const root = this.validateOne(key, entry.path, seen);
            if (root === undefined) continue;
            roots.push(root);
            const granted = {
                ...(entry.grants?.agents === true ? { agents: true } : {}),
                ...(entry.grants?.skills === true ? { skills: true } : {}),
            };
            if (hasGrants(granted)) {
                entries.push({ path: root, grants: granted });
            } else {
                entries.push({ path: root });
            }
        }
        return { roots, entries };
    }

    /**
     * Reject a root that must not become associated.
     *
     * The rules exist because an association IS a permission grant: the
     * model's `write` / `edit` fence widens to cover it. Each rule closes a
     * way that grant could reach further than the user meant.
     *
     * Returns the accepted root, or undefined when the root is a duplicate
     * of one already accepted (same real path, different spelling).
     */
    private validateOne(
        key: WorkspaceAssociationKey,
        root: string,
        seen: Set<string>,
    ): string | undefined {
        if (typeof root !== "string" || root.length === 0) {
            throw new AssociationValidationError("root must be a non-empty string", String(root));
        }
        // The roots that are never a valid grant — $TACO_HOME in either
        // direction, the filesystem root, the home directory. Shared with
        // the IM policy's custom execution directory, which grants the
        // same thing by a different road.
        const safety = checkGrantRootSafety(root);
        if (!safety.ok) {
            throw new AssociationValidationError(`root ${safety.reason}`, root);
        }
        const real = realpathBestEffort(root);
        if (seen.has(real)) return undefined;
        seen.add(real);
        this.assertSafeRoot(key, root, real);
        return root;
    }

    /**
     * The per-root safety rules.
     *
     * Split out from `validate` so each rule reads as one line of intent.
     */
    private assertSafeRoot(key: WorkspaceAssociationKey, root: string, real: string): void {
        // A workspace must not be granted an ancestor of its own root: that
        // would widen its reach beyond the directory the user picked, and the
        // extra room is not visible anywhere in the UI.
        //
        // Only filesystem workspaces have a root to compare against — an IM
        // workspace's id is a URL, and its working directory is a scratch
        // under $TACO_HOME, already excluded by the check above.
        //
        // The workspace's own path is compared as given: it is the directory
        // the user picked, and a workspace id that does not resolve to a
        // directory cannot contain anything.
        if (
            key.scope === "workspace" &&
            !key.id.startsWith(IM_CWD_PREFIX) &&
            !key.id.startsWith(BOT_CWD_PREFIX)
        ) {
            // The workspace's own directory, in its real form: `real` is
            // realpath'd, so comparing a merely-resolved path against it
            // would miss a symlinked parent (macOS resolves /var → /private/var)
            // and let the check pass when it should refuse.
            const own = realpathBestEffort(key.id);
            if (own !== real && isSameOrInside(own, real)) {
                throw new AssociationValidationError(
                    `root must not contain the workspace directory: ${root}`,
                    root,
                );
            }
        }
        // The root must exist and be a directory — an association to a path
        // that is not there grants nothing and hides the mistake.
        //
        // Stat the ORIGINAL path, not `real`: `realpathBestEffort` falls back
        // to the nearest existing ancestor, so a missing directory would
        // otherwise be checked as if it were that ancestor — passing the
        // existence test and comparing against the wrong root.
        let stat: fs.Stats;
        try {
            stat = fs.statSync(root);
        } catch {
            throw new AssociationValidationError(`root does not exist: ${root}`, root);
        }
        if (!stat.isDirectory()) {
            throw new AssociationValidationError(`root must be a directory: ${root}`, root);
        }
    }

    /**
     * Read the document from disk.
     *
     * A missing or corrupt file yields an empty document — never fatal, so a
     * bad edit cannot lock the user out. A file that parses but is not a
     * current document is refused: its associations are not read, and the
     * file is left exactly as it is on disk.
     */
    private load(): { doc: WorkspaceAssociationsDocument; refused: boolean } {
        try {
            const raw = fs.readFileSync(this.filePath, "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                const doc = parsed as WorkspaceAssociationsDocument;
                if (doc.version === ASSOCIATIONS_DOCUMENT_VERSION) return { doc, refused: false };
                this.warnRefused();
                return { doc: {}, refused: true };
            }
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
                log.warn(`failed to read workspace associations: ${String(e)}`);
            }
        }
        return { doc: {}, refused: false };
    }

    /**
     * Warn once that the file on disk is not a current document.
     *
     * The warning names neither the file's path nor its contents: the path
     * is the user's home directory, and the body may hold the directories
     * the user granted.
     */
    private warnRefused(): void {
        if (this.refusalWarned) return;
        this.refusalWarned = true;
        log.warn(
            `workspace associations file ignored: not version ${ASSOCIATIONS_DOCUMENT_VERSION}`,
        );
    }

    private async persist(doc: WorkspaceAssociationsDocument): Promise<void> {
        await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        await writeTextAtomic(this.filePath, `${JSON.stringify(doc, null, 2)}\n`, { secure: true });
    }

    /**
     * Acquire an inter-process lock using mkdir's atomic creation semantics.
     * The lock is intentionally a sibling of the document so all store
     * instances in a daemon, and separate Taco processes, coordinate.
     */
    private async acquireFileLock(): Promise<() => Promise<void>> {
        const lockPath = `${this.filePath}.lock`;
        while (true) {
            try {
                await fs.promises.mkdir(lockPath, { mode: 0o700 });
                const owner = randomUUID();
                await fs.promises.writeFile(path.join(lockPath, "owner"), owner, {
                    encoding: "utf8",
                    mode: 0o600,
                    flag: "wx",
                });
                return async () => {
                    try {
                        const currentOwner = await fs.promises.readFile(
                            path.join(lockPath, "owner"),
                            "utf8",
                        );
                        if (currentOwner === owner) {
                            await fs.promises.rm(lockPath, { recursive: true, force: true });
                        }
                    } catch (e) {
                        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
                    }
                };
            } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
                try {
                    const stat = await fs.promises.stat(lockPath);
                    if (Date.now() - stat.mtimeMs > ASSOCIATIONS_LOCK_STALE_MS) {
                        await fs.promises.rm(lockPath, { recursive: true, force: true });
                        continue;
                    }
                } catch (statError) {
                    // A competing writer may have released the lock between
                    // mkdir and stat. Retry acquisition in that case.
                    if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
                    continue;
                }
                await new Promise((resolve) => setTimeout(resolve, ASSOCIATIONS_LOCK_RETRY_MS));
            }
        }
    }
}
