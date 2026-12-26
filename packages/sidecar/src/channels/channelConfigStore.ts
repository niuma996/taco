/**
 * Per-channel persistent state, one JSON file per channelId under
 * `$TACO_HOME/channels/`. Not stored in taco.json's `channels` array because
 * saveGlobalConfig replaces that array wholesale — concurrent writers would
 * clobber each other. Credentials land here plaintext at 0o600 (matching
 * providerKeyStore) and must never cross the RPC boundary unmasked.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CREDENTIALS_KEY } from "@taco-ai/builtin-channels/contract";
import { tacoHome } from "../config/tacoHome.ts";
import { restrictOwner } from "../lib/fsPermissions.ts";
import { writeTextAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import { isValidChannelId } from "./configValidator.ts";
import type { ChannelAuxStore, ChannelConfigStore } from "./types.ts";

export { CREDENTIALS_KEY };

function channelStateDir(home: string = tacoHome()): string {
    return path.join(home, "channels");
}

export function channelStatePath(channelId: string, home: string = tacoHome()): string {
    return path.join(channelStateDir(home), `${channelId}.json`);
}
const DELIVERY_BINDING_KEY = "deliveryBinding";

function credentialIdentity(value: unknown): string | undefined {
    if (!value || typeof value !== "object") return undefined;
    const fields = value as Record<string, unknown>;
    if (
        typeof fields.accountId === "string" &&
        fields.accountId &&
        typeof fields.baseUrl === "string" &&
        fields.baseUrl
    ) {
        return JSON.stringify(["wechat", fields.accountId, fields.baseUrl]);
    }
    if (typeof fields.botId === "string" && fields.botId) {
        return JSON.stringify(["wecom", fields.botId]);
    }
    return undefined;
}

function sameCredentialIdentity(previous: unknown, next: unknown): boolean {
    const identity = credentialIdentity(previous);
    const nextIdentity = credentialIdentity(next);
    if (identity !== undefined || nextIdentity !== undefined) return identity === nextIdentity;
    // Unknown formats cannot distinguish token refresh from a different account.
    return isDeepStrictEqual(previous, next);
}

/**
 * Whether this channel has credentials on disk. Backs `ChannelStatusEntry.
 * configured`, whose contract is "true once credentials are stored, regardless
 * of current connectivity" — deriving it from the live bind state instead would
 * report false for `error` / `expired`, so the UI could not tell "never bound"
 * from "bound but broken" and would offer Bind where Rebind is correct.
 */
export function hasStoredCredentials(channelId: string, home: string = tacoHome()): boolean {
    try {
        const raw = fs.readFileSync(channelStatePath(channelId, home), "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        return (parsed as Record<string, unknown>)[CREDENTIALS_KEY] != null;
    } catch {
        // Missing / unreadable / corrupt file → treat as not configured. A
        // corrupt file also fails the channel's own load, so re-binding is the
        // correct affordance to surface.
        return false;
    }
}

/**
 * Reads the channel's state file, seeded with its taco.json `config` block so a
 * channel can read its own settings. Persisted state wins on key collision —
 * a token written at runtime must not be reverted by a stale config default.
 *
 * Writes are serialized through a promise chain: the read-modify-write cycle
 * awaits, so two concurrent set() calls would otherwise lose the first value.
 */
const AUX_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

export class FileChannelConfigStore implements ChannelConfigStore {
    private readonly channelId: string;
    private readonly filePath: string;
    private cache?: Record<string, unknown>;
    private readonly writes = new SerialChain();
    private readonly auxStores = new Map<string, { filePath: string; writes: SerialChain }>();
    private readonly seed: Record<string, unknown>;

    constructor(channelId: string, seed: Record<string, unknown> = {}, home: string = tacoHome()) {
        if (!isValidChannelId(channelId)) {
            throw new Error(`invalid channelId: ${channelId}`);
        }
        this.channelId = channelId;
        this.seed = { ...seed };
        // The store owns generations; config defaults must never restore one.
        delete this.seed[DELIVERY_BINDING_KEY];
        this.filePath = channelStatePath(channelId, home);
    }

    aux(name: string): ChannelAuxStore {
        if (!AUX_NAME_PATTERN.test(name)) {
            throw new Error(`invalid aux store name: ${name}`);
        }
        let entry = this.auxStores.get(name);
        if (!entry) {
            entry = {
                filePath: path.join(path.dirname(this.filePath), `${this.channelId}.${name}.json`),
                writes: new SerialChain(),
            };
            this.auxStores.set(name, entry);
        }
        const { filePath, writes } = entry;
        return {
            read: () => {
                try {
                    const raw = fs.readFileSync(filePath, "utf8");
                    return JSON.parse(raw) as unknown;
                } catch {
                    return undefined;
                }
            },
            write: (value: unknown) =>
                writes.run(async () => {
                    const dir = path.dirname(filePath);
                    await fs.promises.mkdir(dir, { recursive: true });
                    await restrictOwner(dir, 0o700);
                    await writeTextAtomic(filePath, JSON.stringify(value), { secure: true });
                }),
            clear: () =>
                writes.run(async () => {
                    await fs.promises.rm(filePath, { force: true });
                }),
        };
    }

    get<T>(name: string): T | undefined {
        return this.load()[name] as T | undefined;
    }

    getDeliveryBinding(): string | undefined {
        const data = this.load();
        const binding = data[DELIVERY_BINDING_KEY];
        return data[CREDENTIALS_KEY] != null && typeof binding === "string" && binding !== ""
            ? binding
            : undefined;
    }

    async ensureDeliveryBinding(): Promise<void> {
        return this.writes.run(async () => {
            const current = this.load();
            if (current[CREDENTIALS_KEY] == null || this.getDeliveryBinding()) return;
            const next = { ...current, [DELIVERY_BINDING_KEY]: randomUUID() };
            await this.persist(next);
            this.cache = next;
        });
    }

    async set<T>(name: string, value: T): Promise<void> {
        if (name === DELIVERY_BINDING_KEY)
            throw new Error("delivery binding is managed by the store");
        return this.writes.run(async () => {
            const next = { ...this.load() };
            if (value === undefined || (name === CREDENTIALS_KEY && value === null))
                delete next[name];
            else next[name] = value;
            if (name === CREDENTIALS_KEY) {
                if (next[CREDENTIALS_KEY] === undefined) delete next[DELIVERY_BINDING_KEY];
                else if (
                    !this.getDeliveryBinding() ||
                    !sameCredentialIdentity(this.load()[CREDENTIALS_KEY], value)
                ) {
                    next[DELIVERY_BINDING_KEY] = randomUUID();
                }
            }
            await this.persist(next);
            this.cache = next;
        });
    }

    /** Drops runtime state and masks any credentials still present in config defaults. */
    async clear(): Promise<void> {
        const knownPaths = new Set([...this.auxStores.values()].map((entry) => entry.filePath));
        const clears = [...this.auxStores.values()].map(({ filePath, writes }) =>
            writes.run(() => fs.promises.rm(filePath, { force: true })),
        );
        await Promise.all([
            this.writes.run(async () => {
                const next = { ...this.seed };
                delete next[CREDENTIALS_KEY];
                // A deletion marker masks credentials still present in taco.json defaults.
                if (this.seed[CREDENTIALS_KEY] != null) await this.persist(next);
                else await fs.promises.rm(this.filePath, { force: true });
                this.cache = next;
            }),
            ...clears,
        ]);
        // Remove companion aux files left on disk from prior instances that
        // never called `.aux(name)` on this store instance.
        const dir = path.dirname(this.filePath);
        const prefix = `${this.channelId}.`;
        const suffix = ".json";
        let entries: string[] = [];
        try {
            entries = await fs.promises.readdir(dir);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await Promise.all(
            entries
                .filter((name) => {
                    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
                    const auxName = name.slice(prefix.length, -suffix.length);
                    return AUX_NAME_PATTERN.test(auxName);
                })
                .map((name) => path.join(dir, name))
                .filter((auxPath) => !knownPaths.has(auxPath))
                .map((auxPath) => fs.promises.rm(auxPath, { force: true })),
        );
    }

    private load(): Record<string, unknown> {
        if (this.cache) return this.cache;
        let persisted: Record<string, unknown> = {};
        try {
            const raw = fs.readFileSync(this.filePath, "utf8");
            const parsed: unknown = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                persisted = parsed as Record<string, unknown>;
            }
        } catch {
            // Missing or corrupt file falls back to seed-only. A corrupt file is
            // not fatal: the channel re-binds rather than failing to start.
        }
        this.cache = { ...this.seed, ...persisted };
        if (this.cache[CREDENTIALS_KEY] === null) delete this.cache[CREDENTIALS_KEY];
        return this.cache;
    }

    private async persist(data: Record<string, unknown>): Promise<void> {
        const dir = path.dirname(this.filePath);
        await fs.promises.mkdir(dir, { recursive: true });
        await restrictOwner(dir, 0o700);
        const persisted = { ...data };
        if (this.seed[CREDENTIALS_KEY] != null && data[CREDENTIALS_KEY] === undefined) {
            persisted[CREDENTIALS_KEY] = null;
        }
        await writeTextAtomic(this.filePath, `${JSON.stringify(persisted, null, 2)}\n`, {
            secure: true,
        });
    }
}
