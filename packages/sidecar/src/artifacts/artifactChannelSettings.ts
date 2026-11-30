import * as fs from "node:fs";
import * as path from "node:path";
import { tacoHome } from "../config/tacoHome.ts";
import { restrictOwnerSync } from "../lib/fsPermissions.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";

interface Preferences {
    channels?: Record<string, boolean>;
}

/** Per-channel artifact opt-in. Explicit UI choices override the legacy env default. */
export class ArtifactChannelSettings {
    private readonly filePath: string;
    private writes: Promise<void> = Promise.resolve();

    constructor(
        home: string = tacoHome(),
        private readonly environment: string | undefined = process.env.TACO_ARTIFACT_CHANNELS,
    ) {
        this.filePath = path.join(home, "artifact-delivery.json");
    }

    enabled(channelId: string): boolean {
        const stored = this.read().channels?.[channelId];
        if (typeof stored === "boolean") return stored;
        return (this.environment ?? "").split(",").some((value) => value.trim() === channelId);
    }

    set(channelId: string, enabled: boolean): Promise<void> {
        const operation = this.writes.then(async () => {
            const current = this.read();
            const next = { version: 1, channels: { ...current.channels, [channelId]: enabled } };
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
            restrictOwnerSync(path.dirname(this.filePath), 0o700);
            await writeJsonAtomic(this.filePath, next, { secure: true, indent: 2 });
        });
        this.writes = operation.catch(() => undefined);
        return operation;
    }

    private read(): Preferences {
        try {
            const value: unknown = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
            if (!value || typeof value !== "object" || Array.isArray(value)) return {};
            const channels = (value as Preferences).channels;
            if (!channels || typeof channels !== "object" || Array.isArray(channels)) return {};
            return {
                channels: Object.fromEntries(
                    Object.entries(channels).filter(
                        (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
                    ),
                ),
            };
        } catch {
            return {};
        }
    }
}
