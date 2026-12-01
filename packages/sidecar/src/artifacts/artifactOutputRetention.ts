import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ImRoute } from "@taco-ai/protocol";
import { isValidChannelId } from "../channels/configValidator.ts";
import { chatPolicyKey } from "../channels/imWorkspacePolicy.ts";
import { makeImSessionsRoot } from "../channels/virtualWorkspace.ts";
import { createLogger } from "../lib/logger.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";

const log = createLogger("artifact-retention");
const ROOT = /^artifact-output-[a-zA-Z0-9]{6}$/;
const HASH = /^[a-f0-9]{64}$/;
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const childPath = (path: string) =>
    !!path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
export const fileIdentity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
export interface ManagedItem {
    path: string;
    kind: "directory" | "file";
    identity: string;
}
interface Receipt extends ManagedItem {
    channel: string;
    chat: string;
    output: string;
    rootIdentity: string;
}
interface Candidate {
    receipt: Receipt;
    file: string;
    source: string;
}

/** Separate from snapshot metadata: a modified original can outlive its frozen copy. */
export class ArtifactOutputRetention {
    constructor(
        private readonly home: string,
        private readonly index: string,
        private readonly isActive: (root: string) => boolean = () => false,
    ) {}

    async register(
        route: ImRoute,
        root: string,
        rootIdentity: string,
        items: ManagedItem[],
    ): Promise<void> {
        if (!items.length || !isValidChannelId(route.channelId) || !ROOT.test(basename(root)))
            return;
        const chat = chatPolicyKey(route);
        const expected = join(
            makeImSessionsRoot(await realpath(this.home), route.channelId),
            "chats",
            chat,
            "scratch",
        );
        if (
            dirname(root) !== expected ||
            (await realpath(root)) !== root ||
            fileIdentity(await lstat(root, { bigint: true })) !== rootIdentity
        )
            return;
        await mkdir(this.index, { recursive: true, mode: 0o700 });
        for (const item of items) {
            if (!childPath(item.path)) continue;
            const receipt: Receipt = {
                channel: route.channelId,
                chat,
                output: basename(root),
                rootIdentity,
                ...item,
            };
            const key = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
            await writeJsonAtomic(join(this.index, key), receipt, { secure: true });
        }
    }

    async sweep(cutoff: number): Promise<void> {
        const names = await readdir(this.index).catch((e) => {
            if (missing(e)) return [];
            throw e;
        });
        if (!names.length) return;
        const home = await realpath(this.home);
        const groups = new Map<string, Candidate[]>();
        for (const name of names) {
            if (!HASH.test(name)) continue;
            const file = join(this.index, name);
            try {
                if (!(await lstat(file)).isFile()) continue;
                const r: Receipt = JSON.parse(await readFile(file, "utf8"));
                if (
                    typeof r.channel !== "string" ||
                    !isValidChannelId(r.channel) ||
                    typeof r.rootIdentity !== "string" ||
                    typeof r.identity !== "string" ||
                    typeof r.chat !== "string" ||
                    typeof r.output !== "string" ||
                    !HASH.test(r.chat) ||
                    !ROOT.test(r.output) ||
                    typeof r.path !== "string" ||
                    !childPath(r.path) ||
                    !["file", "directory"].includes(r.kind)
                )
                    continue;
                const root = join(
                    makeImSessionsRoot(home, r.channel),
                    "chats",
                    r.chat,
                    "scratch",
                    r.output,
                );
                const source = resolve(root, r.path);
                if (relative(root, source) !== r.path) continue;
                const group = groups.get(root) ?? [];
                group.push({ receipt: r, file, source });
                groups.set(root, group);
            } catch (e) {
                log.warn("could not read managed output receipt", String(e));
            }
        }
        for (const [root, group] of groups) {
            if (this.isActive(root)) continue;
            try {
                await this.cleanRoot(root, group, cutoff);
            } catch (e) {
                log.warn("could not clean managed output folder", String(e));
            }
        }
    }

    private async cleanRoot(root: string, group: Candidate[], cutoff: number) {
        const rootId = await currentIdentity(root);
        const directories: string[] = [];
        for (const { receipt, file, source } of group.sort(
            (a, b) => a.source.length - b.source.length,
        )) {
            try {
                if (
                    rootId !== receipt.rootIdentity ||
                    (await currentIdentity(source)) !== receipt.identity
                ) {
                    await unlink(file);
                    continue;
                }
                // A directory and a publication inside it must survive together until the whole directory expires.
                if (directories.some((dir) => childPath(relative(dir, source)))) continue;
                if (receipt.kind === "directory") directories.push(source);
                const nodes: Entry[] = [];
                if (!(await collectExpired(source, cutoff, nodes, 0))) continue;
                // The source may have been replaced between the receipt check and the tree walk.
                const publication = nodes.at(-1);
                if (
                    publication?.identity !== receipt.identity ||
                    publication.kind !== receipt.kind ||
                    (await currentIdentity(root)) !== rootId
                )
                    continue;
                // Never recursively remove the path: a concurrent addition must not be unlinked.
                for (const node of nodes) {
                    const s = await lstat(node.path, { bigint: true });
                    if (
                        fileIdentity(s) !== node.identity ||
                        (await realpath(node.path)) !== node.path
                    )
                        break;
                    if (s.isDirectory()) await rmdir(node.path);
                    else if (s.isFile() && s.ctimeNs === node.ctimeNs) await unlink(node.path);
                    else break;
                }
                if (!(await currentIdentity(source))) await unlink(file);
            } catch (e) {
                if (!missing(e)) log.warn("could not clean managed output", String(e));
            }
        }
        if (
            rootId &&
            group.some((c) => c.receipt.rootIdentity === rootId) &&
            !this.isActive(root) &&
            (await currentIdentity(root)) === rootId
        ) {
            try {
                await rmdir(root);
            } catch (e) {
                if (
                    !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(
                        (e as NodeJS.ErrnoException).code ?? "",
                    )
                )
                    throw e;
            }
        }
    }
}

async function currentIdentity(path: string): Promise<string | undefined> {
    try {
        return (await realpath(path)) === path
            ? fileIdentity(await lstat(path, { bigint: true }))
            : undefined;
    } catch (e) {
        if (missing(e) || (e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
        throw e;
    }
}
interface Entry {
    kind: ManagedItem["kind"];
    path: string;
    identity: string;
    ctimeNs: bigint;
}
async function collectExpired(
    path: string,
    cutoff: number,
    nodes: Entry[],
    depth: number,
): Promise<boolean> {
    if (depth > 32 || nodes.length > 2048 || (await realpath(path)) !== path) return false;
    const s = await lstat(path, { bigint: true });
    if (Number(s.mtimeMs) > cutoff) return false;
    if (s.isDirectory()) {
        for (const child of await readdir(path))
            if (!(await collectExpired(join(path, child), cutoff, nodes, depth + 1))) return false;
    } else if (!s.isFile() || s.nlink !== 1n) return false;
    nodes.push({
        path,
        kind: s.isDirectory() ? "directory" : "file",
        identity: fileIdentity(s),
        ctimeNs: s.ctimeNs,
    });
    return true;
}
