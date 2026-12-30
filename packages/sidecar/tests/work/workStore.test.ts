/**
 * WorkStore: durability, dedup across restarts, and the "never trust a path
 * from outside" rule.
 */

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { settle } from "../../src/work/workState.ts";
import {
    assertSafeWorkId,
    checksumOf,
    isSafeWorkId,
    WorkStore,
    workIdForSource,
} from "../../src/work/workStore.ts";
import { WORK_SCHEMA_VERSION, type WorkRecord } from "../../src/work/workTypes.ts";

function record(sourceEventId: string, overrides: Partial<WorkRecord> = {}): WorkRecord {
    return {
        schemaVersion: WORK_SCHEMA_VERSION,
        workId: workIdForSource(sourceEventId),
        revision: 0,
        kind: "subagent",
        title: "t",
        sourceEventId,
        parentSessionId: "p",
        childSessionId: "c",
        agentType: "explorer",
        status: "running",
        ownerInstanceId: "inst-1",
        createdAt: 1,
        updatedAt: 1,
        attempt: { attemptId: "a-1", startedAt: 1 },
        ...overrides,
    };
}

describe("work.store", () => {
    let root: string;

    before(() => {
        root = mkdtempSync(join(tmpdir(), "taco-work-store-"));
    });
    after(() => rmSync(root, { recursive: true, force: true }));

    it("creates once per source event, even when two launches race", async () => {
        const store = new WorkStore(join(root, "race"));
        const rec = record("subagent:p:race");
        const [a, b] = await Promise.all([store.createIfAbsent(rec), store.createIfAbsent(rec)]);
        assert.equal([a, b].filter((r) => r.created).length, 1, "exactly one creator wins");
        assert.equal(a.record.workId, b.record.workId);
        assert.equal((await store.list()).length, 1);
    });

    it("keeps deleted sources tombstoned across restart and rejects late result writes", async () => {
        const dir = join(root, "tombstone");
        const store = new WorkStore(dir);
        const rec = record("deleted-source", { status: "completed" });
        await store.createIfAbsent(rec);
        assert.equal(await store.markDeleted(rec.workId), "deleted");
        assert.equal(await store.get(rec.workId), undefined);
        await store.delete(rec.workId);
        const restarted = new WorkStore(dir);
        await assert.rejects(restarted.createIfAbsent(rec), /deleted/);
        await assert.rejects(
            restarted.writeResult({ workId: rec.workId, attemptId: "old", text: "late", now: 3 }),
            /deleted/,
        );
        assert.deepEqual(await restarted.list(), []);
        assert.equal(await restarted.markDeleted(rec.workId), "deleted");
    });

    it("does not tombstone running or waiting work", async () => {
        const store = new WorkStore(join(root, "active-delete"));
        for (const status of ["running", "waiting"] as const) {
            const rec = record(`active-${status}`, { status });
            await store.createIfAbsent(rec);
            assert.equal(await store.markDeleted(rec.workId), "running");
            assert.ok(await store.get(rec.workId));
        }
    });

    it("does not overwrite an unrecognized snapshot when its source is replayed", async () => {
        const dir = join(root, "unknown-source");
        const rec = record("unknown-source");
        mkdirSync(join(dir, rec.workId), { recursive: true });
        writeFileSync(
            join(dir, rec.workId, "work.json"),
            JSON.stringify({ ...rec, schemaVersion: 99 }),
        );
        await assert.rejects(new WorkStore(dir).createIfAbsent(rec), /unrecognized/);
    });

    it("declines a stale prune after an interrupted Work resumes", async () => {
        const store = new WorkStore(join(root, "prune-race"));
        const snapshot = record("prune-race", { status: "interrupted" });
        await store.createIfAbsent(snapshot);
        await store.mutate(snapshot.workId, (current) => ({
            ...current,
            status: "running",
            attempt: { attemptId: "new", startedAt: 3 },
        }));
        assert.equal(await store.deleteIfUnchanged(snapshot), false);
        assert.equal((await store.get(snapshot.workId))?.status, "running");
    });

    it("dedups across a restart: a fresh store instance sees the earlier Work", async () => {
        const dir = join(root, "restart");
        const rec = record("subagent:p:restart");
        const first = await new WorkStore(dir).createIfAbsent(rec);
        assert.equal(first.created, true);
        const second = await new WorkStore(dir).createIfAbsent({ ...rec, title: "different" });
        assert.equal(second.created, false);
        assert.equal(second.record.title, "t", "the original record is returned untouched");
    });

    it("serializes concurrent mutations so none is lost", async () => {
        const store = new WorkStore(join(root, "mutate"));
        const rec = record("subagent:p:mutate");
        await store.createIfAbsent(rec);
        await Promise.all(
            Array.from({ length: 20 }, () =>
                store.mutate(rec.workId, (w) => ({ ...w, title: `${w.title}x` })),
            ),
        );
        const final = await store.get(rec.workId);
        assert.equal(final?.title, `t${"x".repeat(20)}`);
        assert.equal(final?.revision, 20, "every write bumped the revision exactly once");
    });

    it("leaves the record alone when the update declines", async () => {
        const store = new WorkStore(join(root, "decline"));
        const rec = record("subagent:p:decline");
        await store.createIfAbsent(rec);
        const done = await store.mutate(rec.workId, (w) =>
            settle(w, { outcome: "completed", now: 5 }),
        );
        assert.equal(done?.record.status, "completed");
        assert.equal(done?.changed, true);
        const again = await store.mutate(rec.workId, (w) =>
            settle(w, { outcome: "error", now: 9 }),
        );
        assert.equal(again?.record.status, "completed");
        assert.equal(again?.changed, false, "the decline is reported, not implied");
        assert.equal(
            again?.record.revision,
            done?.record.revision,
            "a declined update writes nothing",
        );
    });

    it("leaves no temp files behind after writes", async () => {
        const dir = join(root, "tmpfiles");
        const store = new WorkStore(dir);
        const rec = record("subagent:p:tmp");
        await store.createIfAbsent(rec);
        await store.mutate(rec.workId, (w) => ({ ...w, title: "next" }));
        const entries = readdirSync(join(dir, rec.workId));
        assert.deepEqual(
            entries.filter((e) => e.endsWith(".tmp")),
            [],
        );
    });

    describe("results", () => {
        it("round-trips an answer and verifies its checksum", async () => {
            const store = new WorkStore(join(root, "results"));
            const rec = record("subagent:p:res");
            await store.createIfAbsent(rec);
            const stored = await store.writeResult({
                workId: rec.workId,
                attemptId: "a-1",
                text: "the answer",
                now: 1,
            });
            const read = await store.readResult(rec.workId, stored.resultId, stored.checksum);
            assert.equal(read?.text, "the answer");
            assert.equal(stored.checksum, checksumOf("the answer"));
        });

        it("rejects a result whose checksum does not match the record that points at it", async () => {
            const store = new WorkStore(join(root, "results-bad"));
            const rec = record("subagent:p:resbad");
            await store.createIfAbsent(rec);
            const stored = await store.writeResult({
                workId: rec.workId,
                attemptId: "a-1",
                text: "real",
                now: 1,
            });
            assert.equal(
                await store.readResult(rec.workId, stored.resultId, "0".repeat(64)),
                undefined,
            );
        });

        it("writing the same text twice yields the same result id", async () => {
            const store = new WorkStore(join(root, "results-same"));
            const rec = record("subagent:p:ressame");
            await store.createIfAbsent(rec);
            const a = await store.writeResult({
                workId: rec.workId,
                attemptId: "a",
                text: "x",
                now: 1,
            });
            const b = await store.writeResult({
                workId: rec.workId,
                attemptId: "a",
                text: "x",
                now: 2,
            });
            assert.equal(a.resultId, b.resultId);
        });
    });

    describe("ids and paths", () => {
        it("accepts derived ids and rejects anything that could leave the directory", () => {
            assert.ok(isSafeWorkId(workIdForSource("subagent:p:c")));
            for (const bad of [
                "",
                ".",
                "..",
                "../x",
                "a/b",
                "a\\b",
                "a b",
                "a\0b",
                "-lead",
                "x".repeat(200),
            ]) {
                assert.equal(isSafeWorkId(bad), false, JSON.stringify(bad));
                assert.throws(() => assertSafeWorkId(bad));
            }
        });

        it("refuses to read a result id that is not a plain id", async () => {
            const store = new WorkStore(join(root, "paths"));
            assert.equal(await store.readResult("w-x", "../../etc/passwd", "c"), undefined);
        });

        it("ignores directories that are not valid ids when listing", async () => {
            const dir = join(root, "stray");
            const store = new WorkStore(dir);
            await store.createIfAbsent(record("subagent:p:stray"));
            mkdirSync(join(dir, "not a valid id"), { recursive: true });
            assert.equal((await store.list()).length, 1);
        });
    });

    describe("damaged files", () => {
        it("skips a malformed snapshot instead of throwing", async () => {
            const dir = join(root, "damaged");
            const store = new WorkStore(dir);
            const good = record("subagent:p:good");
            await store.createIfAbsent(good);
            const badId = workIdForSource("subagent:p:bad");
            mkdirSync(join(dir, badId), { recursive: true });
            writeFileSync(join(dir, badId, "work.json"), "{ not json");
            const listed = await store.list();
            assert.deepEqual(
                listed.map((w) => w.workId),
                [good.workId],
            );
        });

        it("ignores a snapshot from a future schema rather than guessing", async () => {
            const dir = join(root, "schema");
            const store = new WorkStore(dir);
            const rec = record("subagent:p:future");
            mkdirSync(join(dir, rec.workId), { recursive: true });
            writeFileSync(
                join(dir, rec.workId, "work.json"),
                JSON.stringify({ ...rec, schemaVersion: 99 }),
            );
            assert.equal(await store.get(rec.workId), undefined);
        });

        it("ignores a snapshot whose workId does not match its directory", async () => {
            const dir = join(root, "mismatch");
            const store = new WorkStore(dir);
            const a = record("subagent:p:a");
            const b = record("subagent:p:b");
            mkdirSync(join(dir, a.workId), { recursive: true });
            writeFileSync(join(dir, a.workId, "work.json"), JSON.stringify(b));
            assert.equal(await store.get(a.workId), undefined);
        });
    });

    it("delete removes the whole Work including its results", async () => {
        const store = new WorkStore(join(root, "delete"));
        const rec = record("subagent:p:del");
        await store.createIfAbsent(rec);
        await store.writeResult({ workId: rec.workId, attemptId: "a", text: "x", now: 1 });
        await store.delete(rec.workId);
        assert.equal(await store.get(rec.workId), undefined);
        assert.deepEqual(await store.list(), []);
    });

    describe("cache and secondary index", () => {
        it("returns a defensive copy from list() so caller mutation does not corrupt cache", async () => {
            const store = new WorkStore(join(root, "list-copy"));
            const older = record("subagent:p:older", { createdAt: 10 });
            const newer = record("subagent:p:newer", { createdAt: 20 });
            await store.createIfAbsent(older);
            await store.createIfAbsent(newer);

            const first = await store.list();
            assert.deepEqual(
                first.map((w) => w.workId),
                [newer.workId, older.workId],
            );
            first.reverse();
            first.pop();

            const second = await store.list();
            assert.deepEqual(
                second.map((w) => w.workId),
                [newer.workId, older.workId],
            );
        });

        it("maintains the childSessionId index across create, workspace filter, mutate, and removals", async () => {
            const store = new WorkStore(join(root, "child-index"));
            const wsAOld = record("subagent:p:wsA-old", {
                workspace: "/ws/a",
                childSessionId: "shared-child",
                status: "completed",
                createdAt: 10,
            });
            const wsANew = record("subagent:p:wsA-new", {
                workspace: "/ws/a",
                childSessionId: "shared-child",
                status: "completed",
                createdAt: 30,
            });
            const wsB = record("subagent:p:wsB", {
                workspace: "/ws/b",
                childSessionId: "shared-child",
                status: "completed",
                createdAt: 20,
            });
            const markDelRec = record("subagent:p:mark-del", {
                workspace: "/ws/c",
                childSessionId: "child-mark-del",
                status: "completed",
                createdAt: 40,
            });
            const pruneDelRec = record("subagent:p:prune-del", {
                workspace: "/ws/c",
                childSessionId: "child-prune-del",
                status: "completed",
                createdAt: 50,
            });
            for (const rec of [wsAOld, wsANew, wsB, markDelRec, pruneDelRec]) {
                await store.createIfAbsent(rec);
            }

            assert.equal(
                (await store.findByChildSessionId("shared-child", "/ws/a"))?.workId,
                wsANew.workId,
            );
            assert.equal(
                (await store.findByChildSessionId("shared-child", "/ws/b"))?.workId,
                wsB.workId,
            );
            assert.equal((await store.findByChildSessionId("shared-child"))?.workId, wsANew.workId);

            await store.mutate(wsANew.workId, (current) => ({
                ...current,
                childSessionId: "renamed-child",
            }));
            assert.equal(
                (await store.findByChildSessionId("shared-child", "/ws/a"))?.workId,
                wsAOld.workId,
            );
            assert.equal(
                (await store.findByChildSessionId("renamed-child", "/ws/a"))?.workId,
                wsANew.workId,
            );

            await store.delete(wsANew.workId);
            assert.equal(await store.findByChildSessionId("renamed-child", "/ws/a"), undefined);

            assert.equal(await store.markDeleted(markDelRec.workId), "deleted");
            assert.equal(await store.findByChildSessionId("child-mark-del", "/ws/c"), undefined);

            assert.equal(await store.deleteIfUnchanged(pruneDelRec), true);
            assert.equal(await store.findByChildSessionId("child-prune-del", "/ws/c"), undefined);
        });

        it("keeps cold list() consistent with concurrent create, mutate, and delete", async () => {
            const dir = join(root, "cold-race");
            const writer = new WorkStore(dir);
            const seeded = Array.from({ length: 40 }, (_, i) =>
                record(`subagent:p:seed-${i}`, {
                    childSessionId: `child-${i}`,
                    createdAt: i + 1,
                }),
            );
            for (const rec of seeded) {
                await writer.createIfAbsent(rec);
            }

            const toMutate = seeded[0];
            const toDelete = seeded[1];
            assert.ok(toMutate && toDelete);
            const created = record("subagent:p:race-created", {
                childSessionId: "child-created",
                createdAt: 1000,
            });

            const cold = new WorkStore(dir);
            await Promise.all([
                cold.list(),
                cold.list(),
                cold.mutate(toMutate.workId, (current) => ({
                    ...current,
                    title: "mutated-during-load",
                })),
                cold.delete(toDelete.workId),
                cold.createIfAbsent(created),
            ]);

            const mutatedAfter = await cold.get(toMutate.workId);
            assert.equal(mutatedAfter?.title, "mutated-during-load");
            assert.equal(mutatedAfter?.revision, 1);
            assert.equal(await cold.get(toDelete.workId), undefined);
            assert.equal((await cold.get(created.workId))?.workId, created.workId);

            const listed = await cold.list();
            assert.equal(listed.length, seeded.length);
            assert.equal(
                listed.find((w) => w.workId === toDelete.workId),
                undefined,
            );
            assert.equal(
                listed.find((w) => w.workId === toMutate.workId)?.title,
                "mutated-during-load",
            );
            assert.equal(listed[0]?.workId, created.workId);
        });

        it("evicts cached entry when mutate() detects a corrupted snapshot on disk", async () => {
            const dir = join(root, "corrupt-evict");
            const store = new WorkStore(dir);
            const rec = record("subagent:p:corrupt-evict", {
                childSessionId: "corrupt-child",
            });
            await store.createIfAbsent(rec);
            assert.ok(await store.get(rec.workId));

            writeFileSync(join(dir, rec.workId, "work.json"), "{ corrupted");

            assert.equal(
                await store.mutate(rec.workId, (current) => ({ ...current, title: "next" })),
                undefined,
            );
            assert.equal(await store.get(rec.workId), undefined);
            assert.deepEqual(await store.list(), []);
            assert.equal(await store.findByChildSessionId("corrupt-child"), undefined);
        });

        it("isolates caller inputs and deep-freezes cached records and nested fields", async () => {
            const store = new WorkStore(join(root, "immutability"));
            const attempt = { attemptId: "a-init", startedAt: 1 };
            const input = record("subagent:p:immutable", {
                title: "initial",
                childSessionId: "child-init",
                attempt,
            });
            const created = await store.createIfAbsent(input);
            assert.equal(created.created, true);

            // Mutating the caller's original input (top-level and nested) must
            // not affect the cached snapshot or secondary index.
            const mutableInput = input as {
                title: string;
                childSessionId: string;
                attempt: { attemptId: string };
            };
            mutableInput.title = "caller-mutated";
            mutableInput.childSessionId = "caller-child";
            mutableInput.attempt.attemptId = "caller-attempt";

            const assertFrozenAndIntact = (
                rec: WorkRecord | undefined,
                expectedTitle: string,
                expectedAttemptId: string,
                expectedChildId: string,
            ) => {
                assert.ok(rec);
                assert.equal(rec.title, expectedTitle);
                assert.equal(rec.childSessionId, expectedChildId);
                assert.equal(rec.attempt.attemptId, expectedAttemptId);
                assert.throws(() => {
                    (rec as { title: string }).title = "hijacked";
                }, TypeError);
                assert.throws(() => {
                    (rec as { childSessionId: string }).childSessionId = "hijacked-child";
                }, TypeError);
                assert.throws(() => {
                    (rec.attempt as { attemptId: string }).attemptId = "hijacked-attempt";
                }, TypeError);
            };

            assertFrozenAndIntact(created.record, "initial", "a-init", "child-init");
            assertFrozenAndIntact(await store.get(input.workId), "initial", "a-init", "child-init");
            assertFrozenAndIntact((await store.list())[0], "initial", "a-init", "child-init");
            assertFrozenAndIntact(
                await store.findByChildSessionId("child-init"),
                "initial",
                "a-init",
                "child-init",
            );
            assert.equal(await store.findByChildSessionId("caller-child"), undefined);

            const mutated = await store.mutate(input.workId, (current) => ({
                ...current,
                title: "updated",
                childSessionId: "child-updated",
                attempt: { attemptId: "a-updated", startedAt: 2 },
            }));
            assertFrozenAndIntact(mutated?.record, "updated", "a-updated", "child-updated");
            assertFrozenAndIntact(
                await store.get(input.workId),
                "updated",
                "a-updated",
                "child-updated",
            );
            assert.equal(await store.findByChildSessionId("child-init"), undefined);
            assert.equal((await store.findByChildSessionId("child-updated"))?.workId, input.workId);
            assert.equal(await store.findByChildSessionId("hijacked-child"), undefined);
        });
    });
});
