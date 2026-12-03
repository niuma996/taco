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
import { IM_CWD_PREFIX, makeImPeerAssociationId, parseImCwd } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { createLogger } from "../lib/logger.ts";
import {
    checkGrantRootSafety,
    isSameOrInside,
    realpathBestEffort,
} from "../permissions/grantRootSafety.ts";
import { writeTextAtomic } from "../store/atomicFile.ts";

const log = createLogger("workspace:associations");

/** On-disk schema version. Bumped when the document shape changes. */
const ASSOCIATIONS_DOCUMENT_VERSION = 3;
/** A crashed writer must not leave every later association write blocked. */
const ASSOCIATIONS_LOCK_STALE_MS = 60_000;
const ASSOCIATIONS_LOCK_RETRY_MS = 10;

/** Per-root configuration grants, keyed by root path. */
type GrantsByPath = Record<string, WorkspaceAssociationGrants>;

/**
 * The grants of one storage level, keyed by root path.
 *
 * Kept in a bucket parallel to the roots arrays rather than inside them: a
 * v3 document must stay readable by a v2 sidecar, which would read an
 * object-shaped roots array as empty. The parallel map is simply unknown to
 * the old reader, so the roots it does understand survive untouched.
 */
interface GrantsBuckets {
    workspaces?: Record<string, GrantsByPath>;
    channels?: Record<string, GrantsByPath>;
    peers?: Record<string, GrantsByPath>;
}

export interface WorkspaceAssociationsDocument {
    version?: number;
    /** Workspace-scope sets, keyed by workspace id (cwd path or `im://` URL). */
    workspaces?: Record<string, string[]>;
    /** Channel-scope sets, keyed by channel id. */
    channels?: Record<string, string[]>;
    /** Peer-scope sets, keyed by channel/peer directory. */
    peers?: Record<string, string[]>;
    /** Per-root configuration grants, bucketed like the roots above. */
    grants?: GrantsBuckets;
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
export class AssociationValidationError extends Error {
    constructor(
        message: string,
        readonly path: string,
    ) {
        super(message);
        this.name = "AssociationValidationError";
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
    if (key.id.startsWith(IM_CWD_PREFIX)) return key.id;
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

function associationBucket(
    doc: WorkspaceAssociationsDocument,
    scope: WorkspaceAssociationScope,
): Record<string, string[]> | undefined {
    if (scope === "channel") return doc.channels;
    if (scope === "peer") return doc.peers;
    return doc.workspaces;
}

function grantsBucket(
    doc: WorkspaceAssociationsDocument,
    scope: WorkspaceAssociationScope,
): Record<string, GrantsByPath> | undefined {
    const grants = doc.grants;
    if (!grants) return undefined;
    if (scope === "channel") return grants.channels;
    if (scope === "peer") return grants.peers;
    return grants.workspaces;
}

/**
 * The grants of one root, or undefined when it has none.
 *
 * A corrupt grants value fails closed: an unparsable entry is treated as
 * "not granted" rather than "granted everything".
 */
function grantsOf(byPath: GrantsByPath | undefined, root: string): WorkspaceAssociationGrants {
    const raw = byPath?.[root];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
    const grants: WorkspaceAssociationGrants = {};
    if (raw.agents === true) grants.agents = true;
    if (raw.skills === true) grants.skills = true;
    return grants;
}

/** Whether a root carries any grant at all. */
function hasGrants(grants: WorkspaceAssociationGrants): boolean {
    return grants.agents === true || grants.skills === true;
}

/**
 * Whether a write is the bare root list.
 *
 * A type guard rather than `Array.isArray`: the readonly array form does not
 * narrow through the built-in check.
 */
function isRootList(
    write: WorkspaceAssociationWrite | readonly string[],
): write is readonly string[] {
    return Array.isArray(write);
}

/**
 * The entries of one root array, paired with their grants.
 *
 * The grants map is keyed by the root's stored spelling, so a path that is
 * not in the map has no grants — the common case for a v1/v2 document.
 */
function entriesOf(
    roots: readonly string[],
    byPath: GrantsByPath | undefined,
): WorkspaceAssociationEntry[] {
    return roots.map((root) => {
        const grants = grantsOf(byPath, root);
        return hasGrants(grants) ? { path: root, grants } : { path: root };
    });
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
    private chain: Promise<void> = Promise.resolve();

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
        const doc = this.load();
        const bucket = associationBucket(doc, key.scope);
        const entry = bucket?.[normalizeAssociationKey(key)];
        if (!Array.isArray(entry)) return { roots: [], entries: [] };
        const roots = entry.filter((v): v is string => typeof v === "string");
        const byPath = grantsBucket(doc, key.scope)?.[normalizeAssociationKey(key)];
        return { roots, entries: entriesOf(roots, byPath) };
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
        const doc = this.load();
        const ownEntry = doc.workspaces?.[id];
        if (Array.isArray(ownEntry)) {
            const roots = ownEntry.filter((v): v is string => typeof v === "string");
            return {
                roots,
                entries: entriesOf(roots, doc.grants?.workspaces?.[id]),
                source: own,
            };
        }
        if (workspace.startsWith(IM_CWD_PREFIX)) {
            const route = parseImCwd(workspace);
            if (route) {
                const peerKey: WorkspaceAssociationKey = {
                    scope: "peer",
                    id: makeImPeerAssociationId(route.channelId, route.peerId),
                };
                const peerEntry = doc.peers?.[peerKey.id];
                if (Array.isArray(peerEntry)) {
                    const roots = peerEntry.filter((v): v is string => typeof v === "string");
                    return {
                        roots,
                        entries: entriesOf(roots, doc.grants?.peers?.[peerKey.id]),
                        source: peerKey,
                    };
                }
                const channelEntry = doc.channels?.[route.channelId];
                if (Array.isArray(channelEntry)) {
                    const roots = channelEntry.filter((v): v is string => typeof v === "string");
                    return {
                        roots,
                        entries: entriesOf(roots, doc.grants?.channels?.[route.channelId]),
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
     * A legacy `roots`-only write keeps the grants of the paths it keeps:
     * a client that cannot express grants must not be able to drop them.
     */
    async set(
        key: WorkspaceAssociationKey,
        write: WorkspaceAssociationWrite | readonly string[],
    ): Promise<WorkspaceAssociationResolution> {
        const run = this.chain.then(async () => {
            const release = await this.acquireFileLock();
            try {
                const prepared = this.prepare(key, isRootList(write) ? { roots: write } : write);
                // The lock must cover the read as well as the write. Separate
                // store instances are used by daemon connections, so a lock
                // only around persist() would still allow stale read-modify-
                // writes to discard another connection's entry.
                const doc = this.load();
                const bucket =
                    key.scope === "channel"
                        ? "channels"
                        : key.scope === "peer"
                          ? "peers"
                          : "workspaces";
                const next: WorkspaceAssociationsDocument = { ...doc };
                const entries = { ...(next[bucket] ?? {}) };
                const grants: GrantsBuckets = { ...(next.grants ?? {}) };
                const grantBucket = { ...(grants[bucket] ?? {}) };
                const id = normalizeAssociationKey(key);
                if (prepared.roots.length === 0) {
                    delete entries[id];
                    delete grantBucket[id];
                } else {
                    entries[id] = prepared.roots;
                    if (Object.keys(prepared.grants).length > 0) {
                        grantBucket[id] = prepared.grants;
                    } else {
                        delete grantBucket[id];
                    }
                }
                next[bucket] = entries;
                grants[bucket] = grantBucket;
                next.grants = grants;
                next.version = ASSOCIATIONS_DOCUMENT_VERSION;
                await this.persist(next);
                return prepared;
            } finally {
                await release();
            }
        });
        this.chain = run.then(
            () => undefined,
            () => undefined,
        );
        const prepared = await run;
        return { roots: prepared.roots, entries: prepared.entries };
    }

    /**
     * Normalize a write into the roots to store plus the grants per root.
     *
     * Legacy writes read grants as part of preparation, so callers run this
     * under the same inter-process lock as the document read-modify-write.
     */
    private prepare(
        key: WorkspaceAssociationKey,
        write: WorkspaceAssociationWrite,
    ): {
        roots: string[];
        grants: GrantsByPath;
        entries: WorkspaceAssociationEntry[];
    } {
        const grants: GrantsByPath = {};
        const entries: WorkspaceAssociationEntry[] = [];
        const roots: string[] = [];
        const seen = new Set<string>();
        const incoming: readonly WorkspaceAssociationEntry[] | undefined = write.entries;
        const candidates: readonly WorkspaceAssociationEntry[] =
            incoming ?? (write.roots ?? []).map((path) => ({ path }));
        for (const entry of candidates) {
            const root = this.validateOne(key, entry.path, seen);
            if (root === undefined) continue;
            roots.push(root);
            // A legacy path-only write keeps the grants of the paths it
            // keeps: a client that cannot express grants must not be able to
            // drop them.
            const carried: WorkspaceAssociationGrants | undefined =
                incoming === undefined ? this.storedGrants(key, entry.path) : entry.grants;
            const granted = {
                ...(carried?.agents === true ? { agents: true } : {}),
                ...(carried?.skills === true ? { skills: true } : {}),
            };
            if (hasGrants(granted)) {
                grants[root] = granted;
                entries.push({ path: root, grants: granted });
            } else {
                entries.push({ path: root });
            }
        }
        return { roots, grants, entries };
    }

    /**
     * The grants a root currently carries at one key.
     *
     * Read from the stored document, so it reflects what was actually saved
     * rather than what an earlier read of the same set saw.
     */
    private storedGrants(
        key: WorkspaceAssociationKey,
        root: string,
    ): WorkspaceAssociationGrants | undefined {
        const doc = this.load();
        const byPath = grantsBucket(doc, key.scope)?.[normalizeAssociationKey(key)];
        const grants = grantsOf(byPath, root);
        return hasGrants(grants) ? grants : undefined;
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
        if (key.scope === "workspace" && !key.id.startsWith(IM_CWD_PREFIX)) {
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
     * Read the document from disk. A missing or corrupt file yields an empty
     * document — never fatal, so a bad edit cannot lock the user out.
     */
    private load(): WorkspaceAssociationsDocument {
        try {
            const raw = fs.readFileSync(this.filePath, "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed as WorkspaceAssociationsDocument;
            }
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
                log.warn(`failed to read workspace associations: ${String(e)}`);
            }
        }
        return {};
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
