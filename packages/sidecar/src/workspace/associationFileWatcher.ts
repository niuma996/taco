/** Watches the sidecar-owned association document and emits debounced changes. */

import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type FSWatcher, watch as watchFs } from "chokidar";
import { createLogger } from "../lib/logger.ts";

const log = createLogger("workspace:associationFileWatcher");

export interface AssociationFileWatcherOptions {
    readonly filePath: string;
    readonly debounceMs?: number;
    readonly onChange: () => void | Promise<void>;
}

export class AssociationFileWatcher {
    private readonly filePath: string;
    private readonly debounceMs: number;
    private readonly onChange: AssociationFileWatcherOptions["onChange"];
    private watcher?: FSWatcher;
    private timer?: NodeJS.Timeout;
    private changeRunning = false;
    private changeQueued = false;

    constructor(options: AssociationFileWatcherOptions) {
        this.filePath = resolve(options.filePath);
        this.debounceMs = options.debounceMs ?? 100;
        this.onChange = options.onChange;
    }

    async start(): Promise<void> {
        if (this.watcher) return;
        await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
        const watcher = watchFs(dirname(this.filePath), {
            ignoreInitial: true,
            awaitWriteFinish: false,
        });
        watcher.on("all", (_event, changedPath) => {
            if (resolve(changedPath) !== this.filePath) return;
            this.schedule();
        });
        watcher.on("error", (error) => {
            log.warn(`association watcher error: ${String(error)}`);
        });
        this.watcher = watcher;
        await new Promise<void>((resolveReady) => watcher.once("ready", resolveReady));
    }

    async stop(): Promise<void> {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        this.changeQueued = false;
        const watcher = this.watcher;
        this.watcher = undefined;
        await watcher?.close();
    }

    private schedule(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.queueChange();
        }, this.debounceMs);
        this.timer.unref?.();
    }

    private queueChange(): void {
        this.changeQueued = true;
        if (this.changeRunning) return;
        this.changeRunning = true;
        void this.drainChanges();
    }

    private async drainChanges(): Promise<void> {
        try {
            while (this.changeQueued) {
                this.changeQueued = false;
                await this.onChange();
            }
        } catch (error) {
            log.warn(`association change handling failed: ${String(error)}`);
        } finally {
            this.changeRunning = false;
            if (this.changeQueued) this.queueChange();
        }
    }
}
