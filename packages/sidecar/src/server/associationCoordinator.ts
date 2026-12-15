/**
 * Workspace directory-association coordination: watches the shared
 * `workspace-associations.json` file for external edits, diffs per-workspace
 * grant snapshots, reloads affected live skill/agent catalogs, and fans out
 * `workspace.associations_changed` push notifications.
 */

import { join } from "node:path";
import type { WorkspaceAssociationKey, WorkspaceId } from "@taco-ai/protocol";
import { loadAgents } from "../agents/loadAgents.ts";
import { tacoHome } from "../config/tacoHome.ts";
import { resolveAgentDirs } from "../config/workspaceConfigSources.ts";
import { createLogger } from "../lib/logger.ts";
import { resourceRoot } from "../runtime/runtimeResources.ts";
import type { WorkspaceAssociationsControl } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { SerialChain } from "../store/serial.ts";
import { associatedRootsWithGrant } from "../workspace/associatedConfigSources.ts";
import { AssociationFileWatcher } from "../workspace/associationFileWatcher.ts";
import {
    associationAffectsWorkspace,
    type WorkspaceAssociationStore,
    workspaceAssociationsPath,
} from "../workspace/associationStore.ts";
import type { WorkspaceRegistry } from "./workspaceRegistry.ts";

const log = createLogger("sidecar");

export interface AssociationCoordinatorDeps {
    readonly store: WorkspaceAssociationStore;
    readonly workspaces: WorkspaceRegistry;
    readonly emitPush: (workspace: WorkspaceId, key: WorkspaceAssociationKey) => void;
    readonly filePath?: string;
}

export class AssociationCoordinator {
    private readonly watcher: AssociationFileWatcher;
    private readonly snapshots = new Map<WorkspaceId, AssociationSnapshot>();
    private readonly refreshQueue = new SerialChain();

    /**
     * Control surface consumed by the `workspace.associations.*` handlers.
     * Writes persist through the uncached store, refresh affected live
     * catalogs, and broadcast the change to matching workspaces.
     */
    readonly control: WorkspaceAssociationsControl;

    constructor(private readonly deps: AssociationCoordinatorDeps) {
        this.watcher = new AssociationFileWatcher({
            filePath: deps.filePath ?? workspaceAssociationsPath(),
            onChange: () => this.refreshExternal(),
        });
        this.control = {
            get: (key) => this.deps.store.get(key),
            set: async (key, write) => {
                const stored = await this.deps.store.set(key, write);
                await this.refreshFor(key);
                this.broadcastChanged(key);
                return stored;
            },
            resolve: (workspace) => this.deps.store.resolve(workspace),
            broadcastChanged: (key) => this.broadcastChanged(key),
        };
    }

    /** Start watching for external association file edits. */
    async start(isStopped: () => boolean): Promise<void> {
        try {
            await this.watcher.start();
            if (isStopped()) await this.watcher.stop();
        } catch (err: unknown) {
            log.warn(`association watcher failed to start: ${String(err)}`);
        }
    }

    /** Stop watching and drain any in-flight catalog refresh. */
    async stop(): Promise<void> {
        await this.watcher.stop();
        await this.refreshQueue.run(async () => {});
    }

    /** Capture initial snapshots for all currently live workspaces. */
    captureSnapshots(): void {
        for (const cwd of this.deps.workspaces.keys()) this.captureSnapshot(cwd);
    }

    /** Capture a snapshot for one newly ensured workspace. */
    captureSnapshot(cwd: WorkspaceId): void {
        this.snapshots.set(cwd, snapshotAssociationResolution(this.deps.store.resolve(cwd)));
    }

    /**
     * Fan out association changes only to workspaces whose effective roots may
     * change. The frame names the affected workspace while the key retains the
     * caller's spelling so editors can match their request.
     */
    broadcastChanged(key: WorkspaceAssociationKey): void {
        for (const cwd of this.deps.workspaces.keys()) {
            if (!associationAffectsWorkspace(cwd, key)) continue;
            this.deps.emitPush(cwd, key);
        }
    }

    /**
     * Re-scan the catalogs of every workspace whose associations changed.
     * The store is uncached, so the next scan already sees the new grants;
     * live workspaces hold frozen skill/agent catalogs that need reloading.
     */
    private refreshFor(key: WorkspaceAssociationKey): Promise<void> {
        return this.enqueueRefresh(async () => {
            const builtinDir = join(resourceRoot(), "agents", "builtin");
            for (const cwd of this.deps.workspaces.keys()) {
                if (!associationAffectsWorkspace(cwd, key)) continue;
                const ws = this.deps.workspaces.get(cwd);
                if (!ws) continue;
                await this.refreshWorkspace(cwd, ws, builtinDir);
            }
        });
    }

    private refreshExternal(): Promise<void> {
        return this.enqueueRefresh(() => this.refreshExternalOnce());
    }

    private enqueueRefresh(task: () => Promise<void>): Promise<void> {
        const next = this.refreshQueue.run(task);
        void next.catch((error) => {
            log.warn(`association refresh failed: ${String(error)}`);
        });
        return next;
    }

    private async refreshExternalOnce(): Promise<void> {
        const builtinDir = join(resourceRoot(), "agents", "builtin");
        for (const cwd of this.deps.workspaces.keys()) {
            const ws = this.deps.workspaces.get(cwd);
            if (!ws) continue;
            const previous = this.snapshots.get(cwd);
            const currentResolution = this.deps.store.resolve(cwd);
            const current = snapshotAssociationResolution(currentResolution);
            if (sameAssociationSnapshot(previous, current)) continue;
            try {
                await this.refreshWorkspace(cwd, ws, builtinDir, current);
            } catch (error) {
                log.warn(`association refresh failed for ${cwd}: ${String(error)}`);
                continue;
            }
            const keys = [previous?.source, current.source].filter(isAssociationKey);
            if (keys.length === 0) {
                this.deps.emitPush(cwd, { scope: "workspace", id: cwd });
            } else {
                for (const key of uniqueAssociationKeys(keys)) {
                    this.deps.emitPush(cwd, key);
                }
            }
        }
    }

    private async refreshWorkspace(
        cwd: WorkspaceId,
        ws: WorkspaceRuntime,
        builtinDir: string,
        current = snapshotAssociationResolution(this.deps.store.resolve(cwd)),
    ): Promise<void> {
        const previous = this.snapshots.get(cwd);
        const previousEntries = previous?.entries ?? [];
        const skillsChanged =
            orderedGrantRoots(previousEntries, "skills") !==
            orderedGrantRoots(current.entries, "skills");
        const agentsChanged =
            orderedGrantRoots(previousEntries, "agents") !==
            orderedGrantRoots(current.entries, "agents");
        if (skillsChanged) await ws.reloadSkillsNow();
        if (agentsChanged) {
            ws.reloadAgentsNow(
                await loadAgents({
                    builtinDir,
                    userDirs: resolveAgentDirs(ws.configSources),
                    // Only the user's own global scope may carry an acp
                    // definition; the rescan enforces the same rule as the
                    // initial load.
                    acpDirs: [join(tacoHome(), "agents")],
                }),
            );
        }
        this.snapshots.set(cwd, current);
    }
}

interface AssociationSnapshot {
    readonly entries: readonly { path: string; grants?: { agents?: boolean; skills?: boolean } }[];
    readonly source?: WorkspaceAssociationKey;
}

function snapshotAssociationResolution(resolution: {
    readonly entries: AssociationSnapshot["entries"];
    readonly source?: WorkspaceAssociationKey;
}): AssociationSnapshot {
    return {
        entries: resolution.entries.map((entry) => ({
            path: entry.path,
            ...(entry.grants ? { grants: { ...entry.grants } } : {}),
        })),
        ...(resolution.source ? { source: { ...resolution.source } } : {}),
    };
}

function sameAssociationSnapshot(
    previous: AssociationSnapshot | undefined,
    current: AssociationSnapshot,
): boolean {
    return JSON.stringify(previous) === JSON.stringify(current);
}

function orderedGrantRoots(
    entries: AssociationSnapshot["entries"],
    grant: "agents" | "skills",
): string {
    return JSON.stringify(associatedRootsWithGrant(entries, grant));
}

function isAssociationKey(value: unknown): value is WorkspaceAssociationKey {
    if (!value || typeof value !== "object") return false;
    const key = value as { scope?: unknown; id?: unknown };
    return (
        (key.scope === "workspace" || key.scope === "peer" || key.scope === "channel") &&
        typeof key.id === "string"
    );
}

function uniqueAssociationKeys(
    keys: readonly WorkspaceAssociationKey[],
): WorkspaceAssociationKey[] {
    const seen = new Set<string>();
    return keys.filter((key) => {
        const identity = `${key.scope}:${key.id}`;
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
}
