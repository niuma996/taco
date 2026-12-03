import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { AssociationFileWatcher } from "../../src/workspace/associationFileWatcher.ts";

function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const check = () => {
            if (predicate()) return resolve();
            if (Date.now() >= deadline) return reject(new Error("timed out waiting for watcher"));
            setTimeout(check, 10);
        };
        check();
    });
}

describe("AssociationFileWatcher", () => {
    it("coalesces edits and observes atomic replacement and removal", async (t) => {
        const home = mkdtempSync(join(tmpdir(), "association-watcher-"));
        const file = join(home, "workspace-associations.json");
        const events: number[] = [];
        const watcher = new AssociationFileWatcher({
            filePath: file,
            debounceMs: 30,
            onChange: () => {
                events.push(Date.now());
            },
        });
        t.after(async () => {
            await watcher.stop();
            await rm(home, { recursive: true, force: true });
        });

        await watcher.start();
        await writeFile(file, "{}\n");
        await writeFile(file, '{"workspaces":{}}\n');
        await waitFor(() => events.length === 1);

        const replacement = join(home, "workspace-associations.json.tmp");
        await writeFile(replacement, '{"workspaces":{"/project":[]}}\n');
        await rename(replacement, file);
        await waitFor(() => events.length === 2);

        await rm(file);
        await waitFor(() => events.length === 3);
        assert.equal(events.length, 3);
    });

    it("ignores lock and unrelated files", async (t) => {
        const home = mkdtempSync(join(tmpdir(), "association-watcher-"));
        const file = join(home, "workspace-associations.json");
        const watcher = new AssociationFileWatcher({
            filePath: file,
            debounceMs: 20,
            onChange: () => {
                events.push(Date.now());
            },
        });
        const events: number[] = [];
        t.after(async () => {
            await watcher.stop();
            await rm(home, { recursive: true, force: true });
        });

        await watcher.start();
        await writeFile(join(home, "workspace-associations.json.lock"), "lock");
        await writeFile(join(home, "other.json"), "other");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(events.length, 0);
    });

    it("does not recursively watch subdirectories or unrelated sibling files", async (t) => {
        const home = mkdtempSync(join(tmpdir(), "association-watcher-"));
        await mkdir(join(home, "sessions", "nested"), { recursive: true });
        await writeFile(join(home, "sessions", "nested", "transcript.jsonl"), "{}\n");
        await writeFile(join(home, "config.json"), "{}\n");
        const file = join(home, "workspace-associations.json");
        await writeFile(file, "{}\n");

        const events: number[] = [];
        const watcher = new AssociationFileWatcher({
            filePath: file,
            debounceMs: 20,
            onChange: () => {
                events.push(Date.now());
            },
        });
        t.after(async () => {
            await watcher.stop();
            await rm(home, { recursive: true, force: true });
        });

        await watcher.start();
        const watched = watcher.getWatched();
        const homeResolved = resolve(home);
        assert.equal(watched[join(homeResolved, "sessions")], undefined);
        assert.equal(watched[join(homeResolved, "sessions", "nested")], undefined);
        assert.deepEqual(watched[homeResolved], ["workspace-associations.json"]);

        await writeFile(file, '{"workspaces":{}}\n');
        await waitFor(() => events.length === 1);
    });
});
