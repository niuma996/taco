import { createHash } from "node:crypto";
import { type BigIntStats, constants, createWriteStream } from "node:fs";
import {
    lstat,
    mkdir,
    mkdtemp,
    open,
    readdir,
    readFile,
    realpath,
    rename,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type {
    ArtifactDeliveryStatus,
    ArtifactInspectResult,
    ArtifactSummary,
    ImRoute,
} from "@taco-ai/protocol";
import { detectMimeType, isModelImageMime } from "../attachments/mimeType.ts";

import { createLogger } from "../lib/logger.ts";
import { getPlansDir } from "../plan/planMode.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import {
    ArtifactOutputRetention,
    fileIdentity,
    type ManagedItem,
} from "./artifactOutputRetention.ts";
import { sessionArtifactStagingDir } from "./artifactStaging.ts";

const log = createLogger("artifacts");
const MAX_BYTES = 48 * 1024 * 1024;
const MAX_SESSION_BYTES = 256 * 1024 * 1024;
const MAX_SESSION_ARTIFACTS = 100;
const MAX_STORE_BYTES = 1024 * 1024 * 1024;
const MAX_STORE_ARTIFACTS = 2048;
const MAX_ENTRIES = 2048;
const DAY = 24 * 60 * 60 * 1000;
const STAGING_TTL = 7 * DAY;
const DEFAULT_RETENTION_DAYS = 60;
const ID = /^[a-f0-9]{64}$/;
const SENSITIVE =
    /^(?:\.git|\.taco|\.ssh|\.gnupg|\.aws|\.kube|\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;

export const DIRECTORY_ARTIFACT = Symbol("directory artifact");

export type ArtifactTarget = ImRoute & { bindingId: string };
export interface ArtifactDelivery {
    target: ArtifactTarget;
    status: ArtifactDeliveryStatus;
    attempts: number;
    nextAt: number;
    reason?: string;
}
export interface Snapshot {
    artifact: ArtifactSummary;
    createdAt: number;
    workspace: string;
    sessionId: string;
    entries: string[];
    delivery?: ArtifactDelivery;
}
interface PublishInput {
    workspace: string;
    sessionId: string;
    invocationId: string;
    cwd: string;
    path: string;
    kind: ArtifactSummary["kind"];
    title?: string;
    signal?: AbortSignal;
    /** Optional session-private staging root allowed for absolute paths (local main sessions only). */
    stagingRoot?: string;
    outbound?: { root: string; target: ArtifactTarget; allowed(): boolean };
}

interface PublishPlanInput {
    workspace: string;
    sessionId: string;
    invocationId: string;
    cwd: string;
    planPath: string;
    title?: string;
    signal?: AbortSignal;
}

const PREVIEW_IMAGE_MIMES: ReadonlySet<string> = new Set(["image/svg+xml", "image/bmp"]);

function isPreviewImageMime(mimeType: string): boolean {
    return isModelImageMime(mimeType) || PREVIEW_IMAGE_MIMES.has(mimeType);
}

function textPreviewLimit(mimeType: string): number {
    if (mimeType === "text/html") return 1024 * 1024;
    if (mimeType === "text/markdown") return 512 * 1024;
    if (mimeType.startsWith("text/") || mimeType === "application/json") return 256 * 1024;
    return 0;
}

function findHtmlEntry(entries: readonly string[]): string | undefined {
    return entries.find((entry) => !entry.includes("/") && entry.toLowerCase() === "index.html");
}

function isSafeSingleEntry(name: string | undefined): name is string {
    return (
        typeof name === "string" &&
        name.length > 0 &&
        name !== "." &&
        name !== ".." &&
        !name.includes("/") &&
        !name.includes("\\")
    );
}

function artifactKey(...parts: string[]): string {
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function within(root: string, target: string): boolean {
    const rel = relative(root, target);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function mapIntoRoot(lexicalRoot: string, realRoot: string, candidate: string): string | undefined {
    if (within(realRoot, candidate)) return candidate;
    if (within(lexicalRoot, candidate)) return resolve(realRoot, relative(lexicalRoot, candidate));
    return undefined;
}

function checkName(name: string): void {
    if (SENSITIVE.test(name)) throw new Error("Artifact contains a sensitive path.");
    if (
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ||
        /[\\/:*?"<>|\p{Cc}]/u.test(name) ||
        /[. ]$/.test(name) ||
        Buffer.byteLength(name) > 255
    )
        throw new Error("Artifact contains a non-portable filename.");
}

/** Refuse links in every source path component, including parents of a selected file. */
async function checkedPath(root: string, source: string) {
    const rel = relative(root, source);
    if (!within(root, source)) throw new Error("Artifact path is outside the workspace.");
    if (!rel) throw new Error("The workspace root cannot be published as an artifact.");
    let cursor = root;
    for (const part of rel.split(sep)) {
        checkName(part);
        cursor = join(cursor, part);
        if ((await lstat(cursor)).isSymbolicLink())
            throw new Error("Artifact contains a symbolic link.");
    }
    const actual = await realpath(source);
    if (actual !== source) throw new Error("Artifact path resolves through a link.");
    return lstat(source, { bigint: true });
}

async function readBytes(path: string, length: number, offset = 0): Promise<Buffer> {
    const file = await open(path, "r");
    try {
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
        return bytes.subarray(0, bytesRead);
    } finally {
        await file.close();
    }
}

export class ArtifactStore {
    private readonly writes = new SerialChain();
    onPending?: () => void;

    private readonly outputs?: ArtifactOutputRetention;
    private timer?: ReturnType<typeof setInterval>;
    private sweeping?: Promise<void>;

    constructor(
        private readonly root: string,
        private readonly options: {
            home?: string;
            retentionDays?: () => number | undefined;
            isOutputActive?: (root: string) => boolean;
        } = {},
    ) {
        if (options.home)
            this.outputs = new ArtifactOutputRetention(
                options.home,
                join(root, "managed-outputs"),
                options.isOutputActive,
            );
    }

    private retentionMs(): number {
        return (this.options.retentionDays?.() ?? DEFAULT_RETENTION_DAYS) * DAY;
    }

    sweep(): Promise<void> {
        this.sweeping ??= (async () => {
            await this.scan(true);
            await this.outputs?.sweep(Date.now() - this.retentionMs());
            await this.sweepStagingDirs();
        })().finally(() => {
            this.sweeping = undefined;
        });
        return this.sweeping;
    }

    /** Remove expired per-session artifact-staging directories older than STAGING_TTL. */
    private async sweepStagingDirs(): Promise<void> {
        if (!this.options.home) return;
        const stagingRoot = join(this.options.home, "artifact-staging");
        const cutoff = Date.now() - STAGING_TTL;
        for (const entry of await this.children(stagingRoot)) {
            const dir = join(stagingRoot, entry);
            try {
                let latest = (await stat(dir)).mtimeMs;
                for (const child of await readdir(dir)) {
                    const childStat = await lstat(join(dir, child)).catch(() => undefined);
                    if (childStat && childStat.mtimeMs > latest) latest = childStat.mtimeMs;
                }
                if (latest < cutoff) {
                    await rm(dir, { recursive: true, force: true });
                }
            } catch {
                // Best-effort cleanup; ignore vanished or unreadable entries.
            }
        }
    }

    /**
     * Enforce per-session and global artifact count/byte quotas while sweeping
     * expired records, returning the remaining byte budget for one new artifact.
     */
    private async computeBudget(scope: string): Promise<number> {
        await mkdir(scope, { recursive: true, mode: 0o700 });
        let retained = 0;
        let count = 0;
        let total = 0;
        let totalCount = 0;
        for (const scopeDir of await this.children(this.root)) {
            if (!ID.test(scopeDir)) continue;
            const scopePath = join(this.root, scopeDir);
            for (const child of await this.children(scopePath)) {
                if (!ID.test(child)) continue;
                const old = await this.metadata(join(scopePath, child));
                if (!old) continue;
                if (this.expired(old)) {
                    await rm(join(scopePath, child), { recursive: true, force: true });
                } else {
                    total += old.artifact.size;
                    totalCount++;
                    if (scopePath === scope) {
                        retained += old.artifact.size;
                        count++;
                    }
                }
            }
        }
        if (totalCount >= MAX_STORE_ARTIFACTS) throw new Error("Artifact storage is full.");
        if (count >= MAX_SESSION_ARTIFACTS) {
            throw new Error("This session has reached its artifact limit.");
        }
        return Math.min(MAX_BYTES, MAX_SESSION_BYTES - retained, MAX_STORE_BYTES - total);
    }

    /**
     * Safely copy one verified regular file into a snapshot staging path using
     * `O_NOFOLLOW`, inode/device identity verification, and strict byte cap.
     */
    private async copyRegularFile(
        from: string,
        to: string,
        desc: BigIntStats,
        remaining: number,
        signal?: AbortSignal,
    ): Promise<number> {
        if (!desc.isFile() || desc.nlink > 1n) {
            throw new Error("Artifact contains a special file or hard link.");
        }
        const handle = await open(
            from,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
        let written = 0;
        try {
            const opened = await handle.stat({ bigint: true });
            if (
                !opened.isFile() ||
                opened.nlink > 1n ||
                opened.ino !== desc.ino ||
                opened.dev !== desc.dev ||
                (await realpath(from)) !== from
            ) {
                throw new Error("Artifact source changed while being snapshotted.");
            }
            if (opened.size > remaining) {
                throw new Error("Artifact exceeds its size or session storage limit.");
            }
            const stream = handle.createReadStream({ autoClose: false, end: remaining });
            await pipeline(
                stream,
                async function* (chunks: AsyncIterable<Buffer>) {
                    for await (const chunk of chunks) {
                        written += chunk.length;
                        if (written > remaining) {
                            throw new Error("Artifact exceeds its size or session storage limit.");
                        }
                        yield chunk;
                    }
                },
                createWriteStream(to, { flags: "wx", mode: 0o600 }),
                { signal },
            );
            return written;
        } finally {
            await handle.close();
        }
    }

    startMaintenance(): void {
        if (this.timer) return;
        const run = () => {
            void this.sweep().catch((e) => log.warn("artifact maintenance failed", String(e)));
        };
        this.timer = setInterval(run, DAY);
        this.timer.unref();
        run();
    }

    async stopMaintenance(): Promise<void> {
        clearInterval(this.timer);
        this.timer = undefined;
        await this.sweeping?.catch(() => undefined);
    }

    private exclusive<T>(operation: () => Promise<T>): Promise<T> {
        return this.writes.run(operation);
    }

    private scope(workspace: string, sessionId: string): string {
        return join(this.root, artifactKey(workspace, sessionId));
    }

    private async withStaging<T>(
        scope: string,
        body: (temporary: string, content: string) => Promise<T>,
    ): Promise<T> {
        const temporary = await mkdtemp(join(scope, ".staging-"));
        const content = join(temporary, "content");
        try {
            return await body(temporary, content);
        } finally {
            await rm(temporary, { recursive: true, force: true });
        }
    }

    private recordDir(workspace: string, sessionId: string, id: string): string {
        if (!ID.test(id)) throw new Error("Invalid artifact ID.");
        return join(this.scope(workspace, sessionId), id);
    }

    content(snapshot: Snapshot): string {
        return join(
            this.recordDir(snapshot.workspace, snapshot.sessionId, snapshot.artifact.id),
            "content",
        );
    }

    private async metadata(dir: string): Promise<Snapshot | undefined> {
        try {
            return JSON.parse(await readFile(join(dir, "record.json"), "utf8")) as Snapshot;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
    }

    private async children(dir: string): Promise<string[]> {
        try {
            return (await readdir(dir, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
    }

    private async load(
        workspace: string,
        sessionId: string,
        id: string,
    ): Promise<Snapshot | undefined> {
        const record = await this.metadata(this.recordDir(workspace, sessionId, id));
        if (
            record?.workspace === workspace &&
            record.sessionId === sessionId &&
            record.artifact.id === id &&
            !this.expired(record)
        )
            return record;
        return undefined;
    }

    private expired(record: Snapshot): boolean {
        return (
            record.delivery?.status !== "pending" &&
            record.delivery?.status !== "sending" &&
            Date.now() - record.createdAt >= this.retentionMs()
        );
    }

    async publish(input: PublishInput): Promise<Snapshot> {
        const result = await this.exclusive(async () => {
            const { workspace, sessionId, signal } = input;
            signal?.throwIfAborted();
            const id = artifactKey(workspace, sessionId, input.invocationId);
            const dir = this.recordDir(workspace, sessionId, id);
            const existing = await this.metadata(dir);
            if (existing) return existing;
            let root: string;
            let source: string;
            const pathLooksAbsolute = isAbsolute(input.path) || /^[A-Za-z]:|^\\/.test(input.path);
            if (pathLooksAbsolute) {
                if (!input.stagingRoot) {
                    throw new Error("Use a workspace-relative artifact path.");
                }
                const realStaging = await realpath(input.stagingRoot).catch(() => undefined);
                if (!realStaging) {
                    throw new Error("Use a workspace-relative artifact path.");
                }
                const mapped = mapIntoRoot(
                    resolve(input.stagingRoot),
                    realStaging,
                    resolve(input.path),
                );
                if (!mapped) {
                    throw new Error("Use a workspace-relative artifact path.");
                }
                root = realStaging;
                source = mapped;
            } else {
                root = await realpath(input.cwd);
                source = resolve(root, input.path);
            }
            const info = await checkedPath(root, source);
            if (
                (input.kind === "file" && !info.isFile()) ||
                (input.kind === "directory" && !info.isDirectory())
            )
                throw new Error("Artifact path does not match the declared kind.");
            // Do not recursively snapshot our own storage (including nested TACO_HOME).
            const storeRoot = resolve(this.root);
            if (within(source, storeRoot) || within(storeRoot, source))
                throw new Error("Artifact storage cannot be published.");
            const outbound = input.outbound;
            const canDeliver = outbound && within(outbound.root, source);
            const rootIdentity =
                canDeliver && this.outputs
                    ? fileIdentity(await lstat(outbound.root, { bigint: true }))
                    : undefined;
            const managed: ManagedItem[] = [];
            const scope = this.scope(workspace, sessionId);
            const budget = await this.computeBudget(scope);
            return this.withStaging(scope, async (temporary, content) => {
                const entries: string[] = [];
                let size = 0;
                const copy = async (
                    from: string,
                    to: string,
                    relativeName: string,
                    depth: number,
                ) => {
                    signal?.throwIfAborted();
                    if (
                        depth > 32 ||
                        entries.length >= MAX_ENTRIES ||
                        Buffer.byteLength(relativeName) > 1024
                    )
                        throw new Error("Artifact exceeds the directory entry limit.");
                    const desc = await checkedPath(root, from);
                    // If the turn wrapper itself was published, only its snapshotted top-level children are managed.
                    if (
                        rootIdentity &&
                        outbound &&
                        (source === outbound.root ? depth === 1 : depth === 0)
                    ) {
                        managed.push({
                            path: relative(outbound.root, from),
                            kind: desc.isDirectory() ? "directory" : "file",
                            identity: fileIdentity(desc),
                        });
                    }
                    if (desc.isDirectory()) {
                        if (relativeName) entries.push(`${relativeName}/`);
                        await mkdir(to, { mode: 0o700 });
                        const listing = await readdir(from);
                        const portableNames = new Set<string>();
                        for (const child of listing.sort()) {
                            const folded = child.normalize("NFC").toLowerCase();
                            if (portableNames.has(folded))
                                throw new Error(
                                    "Artifact contains filenames that collide on other platforms.",
                                );
                            portableNames.add(folded);
                            await copy(
                                join(from, child),
                                join(to, child),
                                relativeName ? `${relativeName}/${child}` : child,
                                depth + 1,
                            );
                        }
                        return;
                    }
                    size += await this.copyRegularFile(from, to, desc, budget - size, signal);
                    if (relativeName) entries.push(relativeName);
                };
                await copy(source, content, "", 0);
                const name = basename(source);
                const title = input.title?.replace(/\p{Cc}/gu, "").trim();
                const htmlEntry = input.kind === "directory" ? findHtmlEntry(entries) : undefined;
                const artifact: ArtifactSummary = {
                    version: 1,
                    id,
                    kind: input.kind,
                    name,
                    ...(title ? { title } : {}),
                    mimeType:
                        input.kind === "file"
                            ? await detectMimeType(content, undefined, name)
                            : "application/x-directory",
                    size,
                    entryCount: entries.length,
                    ...(htmlEntry ? { htmlEntry } : {}),
                };
                const now = Date.now();
                const record: Snapshot = {
                    artifact,
                    workspace,
                    sessionId,
                    entries,
                    createdAt: now,
                    ...(canDeliver && outbound.allowed()
                        ? {
                              delivery: {
                                  target: outbound.target,
                                  status: "pending",
                                  attempts: 0,
                                  nextAt: now,
                              },
                          }
                        : {}),
                };
                await writeFile(join(temporary, "record.json"), JSON.stringify(record), {
                    mode: 0o600,
                });
                if (record.delivery && !outbound?.allowed()) {
                    delete record.delivery;
                    await writeFile(join(temporary, "record.json"), JSON.stringify(record));
                }
                signal?.throwIfAborted();
                await rename(temporary, dir);
                if (outbound && rootIdentity && this.outputs) {
                    await this.outputs
                        .register(outbound.target, outbound.root, rootIdentity, managed)
                        .catch((e) =>
                            log.warn("could not register managed output for cleanup", String(e)),
                        );
                }
                return record;
            });
        });
        if (result.delivery?.status === "pending") this.onPending?.();
        return result;
    }

    /**
     * Controlled internal snapshot path for `.taco/plans/<slug>.md` documents
     * published automatically by `planExit`. Keeps `.taco` blocked for general
     * `publishArtifact` calls while snapshotting verified plan markdown files
     * for local desktop viewing.
     */
    async publishPlan(input: PublishPlanInput): Promise<Snapshot> {
        return this.exclusive(async () => {
            const { workspace, sessionId, signal } = input;
            signal?.throwIfAborted();
            const id = artifactKey(workspace, sessionId, input.invocationId);
            const dir = this.recordDir(workspace, sessionId, id);
            const existing = await this.metadata(dir);
            if (existing) return existing;

            const lexicalPlansRoot = resolve(getPlansDir(input.cwd));
            const plansRoot = await realpath(lexicalPlansRoot);
            const source = mapIntoRoot(lexicalPlansRoot, plansRoot, resolve(input.planPath));
            if (source === undefined || source === plansRoot) {
                throw new Error("Plan artifact path must be inside the plans directory.");
            }
            const name = basename(source);
            if (!name.toLowerCase().endsWith(".md")) {
                throw new Error("Plan artifact must be a Markdown (.md) file.");
            }
            const rel = relative(plansRoot, source);
            let cursor = plansRoot;
            for (const part of rel.split(sep)) {
                checkName(part);
                cursor = join(cursor, part);
                if ((await lstat(cursor)).isSymbolicLink()) {
                    throw new Error("Plan artifact contains a symbolic link.");
                }
            }
            const actual = await realpath(source);
            if (actual !== source) {
                throw new Error("Plan artifact resolves through a link.");
            }
            const desc = await lstat(source, { bigint: true });
            if (!desc.isFile() || desc.nlink > 1n) {
                throw new Error("Plan artifact must be a regular file.");
            }

            const scope = this.scope(workspace, sessionId);
            const budget = await this.computeBudget(scope);
            return this.withStaging(scope, async (temporary, content) => {
                const size = await this.copyRegularFile(source, content, desc, budget, signal);

                const title = input.title?.replace(/\p{Cc}/gu, "").trim();
                const artifact: ArtifactSummary = {
                    version: 1,
                    id,
                    kind: "file",
                    name,
                    ...(title ? { title } : {}),
                    mimeType: "text/markdown",
                    size,
                    entryCount: 0,
                };
                const record: Snapshot = {
                    artifact,
                    workspace,
                    sessionId,
                    entries: [],
                    createdAt: Date.now(),
                };
                await writeFile(join(temporary, "record.json"), JSON.stringify(record), {
                    mode: 0o600,
                });
                signal?.throwIfAborted();
                await rename(temporary, dir);
                return record;
            });
        });
    }

    async inspect(
        workspace: string,
        sessionId: string,
        id: string,
    ): Promise<ArtifactInspectResult | undefined> {
        const record = await this.load(workspace, sessionId, id);
        if (!record) return undefined;
        const { artifact, delivery, entries } = record;
        const result: ArtifactInspectResult = {
            artifact,
            ...(delivery ? { delivery: delivery.status } : {}),
        };
        const scopeHash = artifactKey(record.workspace, record.sessionId);
        if (artifact.kind === "directory") {
            result.entries = entries;
            const entryName = isSafeSingleEntry(artifact.htmlEntry)
                ? artifact.htmlEntry
                : findHtmlEntry(entries);
            if (entryName && entries.includes(entryName)) {
                result.localEntryPath = join(this.content(record), entryName);
                result.previewRoute = `${scopeHash}/${artifact.id}/${encodeURIComponent(entryName)}`;
            }
        } else if (isPreviewImageMime(artifact.mimeType) && artifact.size <= 1024 * 1024) {
            result.preview = {
                kind: "image",
                data: (await readBytes(this.content(record), artifact.size)).toString("base64"),
            };
        } else {
            if (artifact.mimeType === "text/html" && isSafeSingleEntry(artifact.name)) {
                result.previewRoute = `${scopeHash}/${artifact.id}/${encodeURIComponent(artifact.name)}`;
            }
            const limit = textPreviewLimit(artifact.mimeType);
            if (limit > 0 && artifact.size <= limit) {
                result.preview = {
                    kind: "text",
                    data: (await readBytes(this.content(record), artifact.size)).toString("utf8"),
                };
            }
        }
        return result;
    }

    async read(
        workspace: string,
        sessionId: string,
        id: string,
        offset: number,
    ): Promise<string | null | undefined | typeof DIRECTORY_ARTIFACT> {
        const record = await this.load(workspace, sessionId, id);
        if (!record) return undefined;
        if (record.artifact.kind !== "file") return DIRECTORY_ARTIFACT;
        if (offset >= record.artifact.size) return null;
        try {
            const bytes = await readBytes(
                this.content(record),
                Math.min(record.artifact.size - offset, 512 * 1024),
                offset,
            );
            return bytes.toString("base64");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
    }

    async scan(cleanExpired = false): Promise<Snapshot[]> {
        return this.exclusive(async () => {
            const outstanding: Snapshot[] = [];
            for (const scope of await this.children(this.root)) {
                if (!ID.test(scope)) continue;
                const dir = join(this.root, scope);
                for (const id of await this.children(dir)) {
                    const path = join(dir, id);
                    if (id.startsWith(".staging-")) {
                        if (cleanExpired && Date.now() - (await stat(path)).mtimeMs >= STAGING_TTL)
                            await rm(path, { recursive: true, force: true });
                        continue;
                    }
                    if (!ID.test(id)) continue;
                    const record = await this.metadata(path);
                    if (
                        !record ||
                        artifactKey(record.workspace, record.sessionId) !== scope ||
                        record.artifact.id !== id
                    )
                        continue;
                    if (cleanExpired && this.expired(record))
                        await rm(path, { recursive: true, force: true });
                    else if (
                        record.delivery?.status === "pending" ||
                        record.delivery?.status === "sending"
                    )
                        outstanding.push(record);
                }
            }
            return outstanding;
        });
    }

    async updateDelivery(
        snapshot: Snapshot,
        status: ArtifactDeliveryStatus,
        fields: Partial<Pick<ArtifactDelivery, "attempts" | "nextAt" | "reason">> = {},
    ): Promise<boolean> {
        return this.exclusive(async () => {
            const dir = this.recordDir(
                snapshot.workspace,
                snapshot.sessionId,
                snapshot.artifact.id,
            );
            const current = await this.metadata(dir);
            if (!current?.delivery || current.delivery.status !== snapshot.delivery?.status)
                return false;
            const next = { ...current, delivery: { ...current.delivery, ...fields, status } };
            await writeJsonAtomic(join(dir, "record.json"), next, { secure: true });
            snapshot.delivery = next.delivery;
            return true;
        });
    }

    async removeSession(workspace: string, sessionId: string): Promise<void> {
        await this.exclusive(async () => {
            await rm(this.scope(workspace, sessionId), { recursive: true, force: true });
            if (this.options.home) {
                await rm(sessionArtifactStagingDir(workspace, sessionId, this.options.home), {
                    recursive: true,
                    force: true,
                });
            }
        });
    }
}
