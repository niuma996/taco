/**
 * Persistent store for IM workspace policies.
 *
 * Lives at `$TACO_HOME/im-workspace-policies/<channelId>.json` — deliberately
 * NOT inside ChannelConfigStore, because WeChat logout() calls
 * ctx.config.clear() which wipes that file's entire contents. Admin-granted
 * policy must survive unbind / rebind cycles.
 *
 * WARNING for callers of the mutating methods: `SidecarServer.ensureWorkspace`
 * caches WorkspaceRuntimes, so a policy write has no effect on an already
 * constructed workspace. The server must invalidate the affected im://
 * workspaces after a successful write (see policyInvalidation in server.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { tacoHome } from "../config/tacoHome.ts";
import { restrictOwner } from "../lib/fsPermissions.ts";
import { createLogger } from "../lib/logger.ts";
import { checkGrantRootSafety } from "../permissions/grantRootSafety.ts";
import { writeTextAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import {
    chatPolicyKey,
    IM_POLICY_DOCUMENT_VERSION,
    type ImRoute,
    type ImWorkspacePolicy,
    type ImWorkspacePolicyDocument,
    type ImWorkspacePolicyPatch,
    mergeImWorkspacePolicyPatch,
    migrateLegacyImPolicyDocument,
    resolveImWorkspacePolicyFromDocument,
    validatePartial,
} from "./imWorkspacePolicy.ts";

const log = createLogger("channel:im-policy-store");

function imWorkspacePoliciesDir(home: string = tacoHome()): string {
    return path.join(home, "im-workspace-policies");
}

export function imWorkspacePoliciesPath(channelId: string, home: string = tacoHome()): string {
    return path.join(imWorkspacePoliciesDir(home), `${channelId}.json`);
}

function notifiedPath(home: string): string {
    return path.join(imWorkspacePoliciesDir(home), "notified.json");
}

/**
 * A custom execution directory is a grant of the same kind as an associated
 * directory: it BECOMES the IM workspace's root, and that root is what the
 * read/write fence measures against. So it is held to the same rules — no
 * $TACO_HOME (it holds the API keys and the shell permission rules), no
 * filesystem root, no home directory.
 *
 * Checked on the patch, not on the merged document: a directory that was
 * granted before this rule existed (or hand-edited into the file) must not
 * block every later policy write. The runtime refuses it instead — see
 * `resolveImExecutionCwd`.
 */
function assertSafeExecutionDir(patch: ImWorkspacePolicyPatch, source: string): void {
    const dir = patch.executionDir;
    if (dir?.mode !== "custom" || !dir.path) return;
    const verdict = checkGrantRootSafety(dir.path);
    if (!verdict.ok) {
        throw new Error(
            `invalid im policy executionDir.path from ${source}: execution directory ${verdict.reason}`,
        );
    }
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Read-only normalization for pre-v0.3.0 on-disk policy layers that stored
 * `binding.executionCwd` or `perChatScratch` instead of `executionDir`.
 * Without this, an untouched file would silently fall back to the parent
 * layer's execution directory instead of honoring the saved path.
 */
function normalizeLegacyExecutionDirLayer(raw: unknown): { value: unknown; changed: boolean } {
    if (!isRecord(raw) || !("binding" in raw || "perChatScratch" in raw)) {
        return { value: raw, changed: false };
    }
    const { binding, perChatScratch, ...rest } = raw;
    if (rest.executionDir === undefined) {
        if (
            isRecord(binding) &&
            typeof binding.executionCwd === "string" &&
            path.isAbsolute(binding.executionCwd)
        ) {
            rest.executionDir = { mode: "custom", path: binding.executionCwd };
        } else if (perChatScratch === true) {
            rest.executionDir = { mode: "per-chat" };
        } else if (perChatScratch === false) {
            rest.executionDir = { mode: "shared" };
        }
    }
    return { value: rest, changed: true };
}

function normalizeLegacyExecutionDirDocument(
    doc: ImWorkspacePolicyDocument,
    channelId: string,
): ImWorkspacePolicyDocument {
    let changed = false;
    let nextDefault = doc.default;
    if (doc.default !== undefined) {
        const res = normalizeLegacyExecutionDirLayer(doc.default);
        if (res.changed) {
            changed = true;
            nextDefault = res.value as ImWorkspacePolicyPatch;
        }
    }
    let nextChats = doc.chats;
    if (isRecord(doc.chats)) {
        let chatsChanged = false;
        const mapped: Record<string, ImWorkspacePolicyPatch> = {};
        for (const [key, layer] of Object.entries(doc.chats)) {
            const res = normalizeLegacyExecutionDirLayer(layer);
            if (res.changed) chatsChanged = true;
            mapped[key] = res.value as ImWorkspacePolicyPatch;
        }
        if (chatsChanged) {
            changed = true;
            nextChats = mapped;
        }
    }
    if (!changed) return doc;
    log.warn(
        `normalized legacy binding/perChatScratch fields on read for channel ${channelId}; re-save policy to persist canonical executionDir`,
    );
    return {
        ...doc,
        ...(nextDefault !== undefined ? { default: nextDefault } : {}),
        ...(nextChats !== undefined ? { chats: nextChats } : {}),
    };
}

export class ImWorkspacePolicyStore {
    private readonly home: string;
    private readonly policiesDir: string;
    private readonly notifiedFile: string;
    private readonly notified = new Set<string>();
    private readonly writes = new SerialChain();

    constructor(home: string = tacoHome()) {
        this.home = home;
        this.policiesDir = imWorkspacePoliciesDir(home);
        this.notifiedFile = notifiedPath(home);
        this.loadNotified();
    }

    /** Synchronous resolution from disk. Fail-closed. */
    resolve(route: ImRoute): ImWorkspacePolicy {
        const doc = this.loadDocument(route.channelId);
        return resolveImWorkspacePolicyFromDocument(doc, route);
    }

    /**
     * Public raw read of the channel's policy document ({} when absent).
     * Deliberately uncached — matches `resolve()`'s contract so hand-edited
     * JSON is visible on the next call without restart. The admin RPC
     * `imPolicy.get` uses this to render the editor.
     */
    readDocument(channelId: string): ImWorkspacePolicyDocument {
        return this.loadDocument(channelId) ?? {};
    }

    /**
     * Merge `patch` into the channel default. Fields the patch omits are
     * preserved — editing one field must not silently revoke unrelated grants.
     */
    async setChannelDefault(channelId: string, patch: ImWorkspacePolicyPatch): Promise<void> {
        const source = `channel-default:${channelId}`;
        validatePartial(patch, source);
        assertSafeExecutionDir(patch, source);
        await this.updateDocument(channelId, (d) => {
            const merged = mergeImWorkspacePolicyPatch(d.default ?? {}, patch);
            validatePartial(merged, source);
            return { ...d, default: merged };
        });
    }

    /** Merge `patch` into this chat's override; omitted fields are preserved. */
    async setChatOverride(route: ImRoute, patch: ImWorkspacePolicyPatch): Promise<void> {
        const source = `chat-override:${route.channelId}`;
        validatePartial(patch, source);
        assertSafeExecutionDir(patch, source);
        const key = chatPolicyKey(route);
        await this.updateDocument(route.channelId, (d) => {
            const merged = mergeImWorkspacePolicyPatch(d.chats?.[key] ?? {}, patch);
            validatePartial(merged, source);
            return { ...d, chats: { ...(d.chats ?? {}), [key]: merged } };
        });
    }

    async clearChatOverride(route: ImRoute): Promise<void> {
        const key = chatPolicyKey(route);
        await this.clearChatOverrideByKey(route.channelId, key);
    }

    /**
     * Drop a chat override by its raw chats-map key. Needed when clearing an
     * orphan override — the conversation that owned the key is no longer
     * routed, so the (peerId, chatId) route cannot be reconstructed from
     * the sha256 alone. No-op if the key is absent (avoid touching disk
     * for stale writes), but never throws.
     */
    async clearChatOverrideByKey(channelId: string, key: string): Promise<void> {
        await this.updateDocument(channelId, (d) => {
            const chats = { ...(d.chats ?? {}) };
            delete chats[key];
            return { ...d, chats };
        });
    }

    /**
     * Wait for every queued write to finish.
     *
     * A read can start a background migration write-back that the caller
     * never awaits, so the disk is not necessarily quiet when a write call
     * resolves. Anything that tears the store's directory down — a test, a
     * daemon shutdown — needs to know when the writes have landed.
     */
    async flush(): Promise<void> {
        await this.writes.run(async () => {});
    }

    hasNotified(workspaceKey: string): boolean {
        return this.notified.has(workspaceKey);
    }

    async markNotified(workspaceKey: string): Promise<void> {
        if (this.notified.has(workspaceKey)) return;
        this.notified.add(workspaceKey);
        await this.persistNotified();
    }

    /**
     * Read the channel's policy document from disk on every call — deliberately
     * uncached.
     *
     * `resolve()` is only reached from `ensureWorkspace`'s cache-miss branch, so
     * this runs once per workspace lifetime: a cold path where one small file
     * read costs nothing. An in-memory cache here would instead be actively
     * harmful, because editing the JSON by hand is currently the only way to
     * configure a policy, and a cached document would ignore that edit until
     * the sidecar restarted.
     */
    private loadDocument(
        channelId: string,
        persistMigration = true,
    ): ImWorkspacePolicyDocument | undefined {
        try {
            const raw = fs.readFileSync(imWorkspacePoliciesPath(channelId, this.home), "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                const doc = normalizeLegacyExecutionDirDocument(
                    parsed as ImWorkspacePolicyDocument,
                    channelId,
                );
                if (doc.version !== undefined) return doc;
                // Write the migration back once so the file on disk stops
                // describing the pre-0.2.11 (wider) auto semantics.
                const migrated = migrateLegacyImPolicyDocument(doc);
                if (persistMigration) {
                    // Re-read inside the transaction: a queued admin write may already
                    // have replaced this legacy snapshot by the time migration runs.
                    this.updateDocument(channelId, (current) => current).catch((e: unknown) =>
                        log.warn(`im policy migration write-back failed for ${channelId}: ${e}`),
                    );
                }
                return migrated;
            }
        } catch {
            // Missing or corrupt file resolves to defaults — never fatal.
        }
        return undefined;
    }

    private updateDocument(
        channelId: string,
        mutate: (d: ImWorkspacePolicyDocument) => ImWorkspacePolicyDocument,
    ): Promise<void> {
        return this.writes.run(async () => {
            const current = this.loadDocument(channelId, false) ?? {};
            const next = mutate(current);
            const filePath = imWorkspacePoliciesPath(channelId, this.home);
            await fs.promises.mkdir(this.policiesDir, { recursive: true, mode: 0o700 });
            await writeTextAtomic(
                filePath,
                `${JSON.stringify({ ...next, version: IM_POLICY_DOCUMENT_VERSION }, null, 2)}\n`,
                {
                    secure: true,
                },
            );
        });
    }

    private loadNotified(): void {
        try {
            const raw = fs.readFileSync(this.notifiedFile, "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                const keys = Object.keys(parsed as Record<string, unknown>);
                for (const k of keys) this.notified.add(k);
            }
        } catch {
            // Absent / corrupt notified.json → treat as nothing notified yet.
        }
    }

    private persistNotified(): Promise<void> {
        return this.writes.run(async () => {
            const data: Record<string, true> = {};
            for (const k of this.notified) data[k] = true;
            await fs.promises.mkdir(this.policiesDir, { recursive: true });
            await restrictOwner(this.policiesDir, 0o700);
            await writeTextAtomic(this.notifiedFile, `${JSON.stringify(data, null, 2)}\n`, {
                secure: true,
            });
        });
    }
}
// Re-exported for callers that validate a patch before persisting.
