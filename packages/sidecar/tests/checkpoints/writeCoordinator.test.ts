import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    enqueueCheckpointIndexWrite,
    waitForAllCheckpointIndexes,
} from "../../src/checkpoints/writeCoordinator.ts";

test("serializes aliases that resolve to the same checkpoint index", async () => {
    const root = await mkdtemp(join(tmpdir(), "taco-checkpoint-coordinator-"));
    try {
        const real = join(root, "real");
        const alias = join(root, "alias");
        await mkdir(real);
        await symlink(real, alias, "dir");

        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let firstStarted = false;
        let secondStarted = false;
        const first = enqueueCheckpointIndexWrite(join(real, "index.json"), async () => {
            firstStarted = true;
            await gate;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const second = enqueueCheckpointIndexWrite(join(alias, "index.json"), async () => {
            secondStarted = true;
        });

        assert.equal(firstStarted, true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(secondStarted, false);
        release();
        await Promise.all([first, second]);
        assert.equal(secondStarted, true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("waitForAllCheckpointIndexes drains concurrent writes across distinct paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "taco-checkpoint-drain-"));
    try {
        let releaseA!: () => void;
        let releaseB!: () => void;
        const gateA = new Promise<void>((resolve) => {
            releaseA = resolve;
        });
        const gateB = new Promise<void>((resolve) => {
            releaseB = resolve;
        });
        const finished: string[] = [];
        void enqueueCheckpointIndexWrite(join(root, "a.json"), async () => {
            await gateA;
            finished.push("a");
        });
        void enqueueCheckpointIndexWrite(join(root, "b.json"), async () => {
            await gateB;
            finished.push("b");
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        let drained = false;
        const draining = waitForAllCheckpointIndexes().then(() => {
            drained = true;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(drained, false);
        releaseA();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(drained, false);
        releaseB();
        await draining;
        assert.equal(drained, true);
        assert.deepEqual(finished.sort(), ["a", "b"]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
