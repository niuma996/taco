/**
 * Work identity across workspaces: a Work is addressed by the composite of
 * its workspace and its source event, so two projects can hold the same
 * session id without sharing records. A record answers only to the id it was
 * written under.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ImRoute } from "@taco-ai/protocol";
import { asSessionId, makeImCwd } from "@taco-ai/protocol";
import { sourceEventIdFor, WorkService } from "../../src/work/workService.ts";
import { workIdForSource } from "../../src/work/workStore.ts";
import { WORK_SCHEMA_VERSION, type WorkRecord } from "../../src/work/workTypes.ts";

const channels = {
    sendText: async () => ({ kind: "confirmed" as const }),
    maxMessageLength: () => 1000,
    getDeliveryBinding: () => "binding-1",
};

async function withService(
    t: import("node:test").TestContext,
    run: (service: WorkService, root: string) => Promise<void>,
    resolveRoute: (sessionId: string, workspace?: string) => ImRoute | undefined = () => undefined,
): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "taco-work-identity-"));
    const service = new WorkService({ root, instanceId: "i", channels, resolveRoute });
    t.after(async () => {
        service.stop();
        await rm(root, { recursive: true, force: true });
    });
    await run(service, root);
}

/** A record stored under the pre-workspace id: the source hash alone. */
function preWorkspaceRecord(sourceEventId: string, workspace?: string): WorkRecord {
    return {
        schemaVersion: WORK_SCHEMA_VERSION,
        workId: workIdForSource(sourceEventId),
        revision: 0,
        kind: "subagent",
        title: "old",
        sourceEventId,
        ...(workspace === undefined ? {} : { workspace }),
        parentSessionId: "p",
        childSessionId: "c",
        agentType: "e",
        status: "running",
        ownerInstanceId: "i",
        createdAt: 1,
        updatedAt: 1,
        attempt: { attemptId: "att-1", startedAt: 1 },
    };
}

it("separates same-sessionId launches across workspaces", async (t) => {
    await withService(t, async (service) => {
        const parent = asSessionId("shared-parent");
        const a = await service.onLaunch({
            workspace: "/ws/a",
            parentSessionId: parent,
            parentToolCallId: "tc-1",
            childSessionId: asSessionId("child-a"),
            agentType: "e",
        });
        const b = await service.onLaunch({
            workspace: "/ws/b",
            parentSessionId: parent,
            parentToolCallId: "tc-1",
            childSessionId: asSessionId("child-b"),
            agentType: "e",
        });
        assert.ok(a && b);
        assert.notEqual(a, b);
        assert.equal((await service.store.list()).length, 2);
        assert.equal(service.workIdFor(parent, "tc-1", "/ws/a"), a);
        assert.equal(service.workIdFor(parent, "tc-1", "/ws/b"), b);
        // The unscoped id addresses no record once both scoped ones exist;
        // it must never select one project arbitrarily.
        const unscoped = workIdForSource(sourceEventIdFor("shared-parent", "tc-1"));
        assert.equal(await service.store.resolveId(unscoped), undefined);
        const undecided = await service.beginParentNotice(unscoped, false);
        assert.notEqual(undecided.mode, "capture");
        assert.equal((await service.store.get(a))?.parentNotice, undefined);
        assert.equal((await service.store.get(b))?.parentNotice, undefined);

        // Recovery by child session is scoped: the other workspace cannot see it.
        assert.equal(
            (await service.store.findByChildSessionId("child-a", "/ws/b"))?.workId,
            undefined,
        );
        assert.equal((await service.store.findByChildSessionId("child-a", "/ws/a"))?.workId, a);

        // Settling one leaves the other running.
        await service.onSettle(a, parent, {
            outcome: "completed",
            resultText: "done",
            partial: false,
        });
        assert.equal((await service.store.get(a))?.status, "completed");
        assert.equal((await service.store.get(b))?.status, "running");
    });
});

it("creates the scoped record instead of adopting a pre-workspace one", async (t) => {
    await withService(t, async (service) => {
        const source = sourceEventIdFor("p", "tc");
        const seeded = await service.store.createIfAbsent(preWorkspaceRecord(source, "/ws/a"));
        assert.equal(seeded.created, true);

        const workId = await service.onLaunch({
            workspace: "/ws/a",
            parentSessionId: asSessionId("p"),
            parentToolCallId: "tc",
            childSessionId: asSessionId("c"),
            agentType: "e",
        });
        const scoped = workIdForSource(source, "/ws/a");
        assert.equal(workId, scoped);
        assert.notEqual(workId, seeded.record.workId);
        assert.equal((await service.store.list()).length, 2);

        // Each id reaches only its own record.
        assert.equal((await service.get(scoped)).work?.workId, scoped);
        assert.equal((await service.get(seeded.record.workId)).work?.workId, seeded.record.workId);
    });
});

it("does not adopt an old record from another or unknown workspace", async (t) => {
    await withService(t, async (service) => {
        const source = sourceEventIdFor("p", "tc");
        await service.store.createIfAbsent(preWorkspaceRecord(source, "/ws/a"));

        const otherWorkspace = await service.onLaunch({
            workspace: "/ws/b",
            parentSessionId: asSessionId("p"),
            parentToolCallId: "tc",
            childSessionId: asSessionId("c-b"),
            agentType: "e",
        });
        assert.equal(otherWorkspace, workIdForSource(source, "/ws/b"));
        assert.equal((await service.store.list()).length, 2);

        const unknownSource = sourceEventIdFor("p-unknown", "tc");
        await service.store.createIfAbsent(preWorkspaceRecord(unknownSource));
        const scopedUnknown = await service.onLaunch({
            workspace: "/ws/b",
            parentSessionId: asSessionId("p-unknown"),
            parentToolCallId: "tc",
            childSessionId: asSessionId("c-unknown"),
            agentType: "e",
        });
        assert.equal(scopedUnknown, workIdForSource(unknownSource, "/ws/b"));
        assert.equal((await service.store.list()).length, 4);
    });
});

it("does not claim a legacy notification from another or unknown workspace", async (t) => {
    await withService(t, async (service) => {
        const old = {
            ...preWorkspaceRecord(sourceEventIdFor("p", "tc"), "/ws/a"),
            status: "completed" as const,
        };
        await service.store.createIfAbsent(old);
        assert.deepEqual(
            await service.beginParentNotice(old.workId, true, {
                workspace: "/ws/b",
                sessionId: "p",
            }),
            { mode: "skip" },
        );
        assert.equal((await service.store.get(old.workId))?.parentNotice, undefined);
        const unknown = {
            ...preWorkspaceRecord(sourceEventIdFor("p", "unknown")),
            status: "completed" as const,
        };
        await service.store.createIfAbsent(unknown);
        assert.deepEqual(
            await service.beginParentNotice(unknown.workId, true, {
                workspace: "/ws/a",
                sessionId: "p",
            }),
            { mode: "skip" },
        );
    });
});

it("keeps tombstones scoped across restart", async (t) => {
    await withService(t, async (service, root) => {
        const source = sourceEventIdFor("p", "tc");
        const scoped = await service.controller.start({
            sourceEventId: source,
            workspace: "/ws/a",
            parentSessionId: "p",
            childSessionId: "shared-child",
            agentType: "e",
            title: "a",
        });
        await service.controller.waitForInput(
            scoped.workId,
            { sessionId: "shared-child", toolCallId: "q", toolName: "askUser" },
            scoped.attempt.attemptId,
        );
        assert.equal((await service.get(scoped.workId)).work?.workId, scoped.workId);
        assert.equal(
            (await service.cancel(scoped.workId, "other-attempt")).outcome,
            "attempt_mismatch",
        );
        assert.equal(
            (await service.cancel(scoped.workId, scoped.attempt.attemptId)).outcome,
            "accepted",
        );
        assert.equal((await service.retryDelivery(scoped.workId)).outcome, "not_retryable");
        assert.equal((await service.delete(scoped.workId)).outcome, "deleted");
        const restarted = new WorkService({
            root,
            instanceId: "i2",
            channels,
            resolveRoute: () => undefined,
        });
        t.after(() => restarted.stop());
        assert.equal((await restarted.get(scoped.workId)).work, null);
        const b = await restarted.controller.start({
            sourceEventId: source,
            workspace: "/ws/b",
            parentSessionId: "p",
            childSessionId: "shared-child",
            agentType: "e",
            title: "b",
        });
        assert.notEqual(b.workId, scoped.workId);
        assert.equal((await restarted.get(scoped.workId)).work, null);
        assert.equal(
            (await restarted.cancel(scoped.workId, b.attempt.attemptId)).outcome,
            "not_found",
        );
        assert.equal((await restarted.store.get(b.workId))?.status, "running");
    });
});

it("honors a deletion marker only for the id it names", async (t) => {
    await withService(t, async (service, root) => {
        const source = sourceEventIdFor("p", "tc");
        const old = workIdForSource(source);
        await mkdir(join(root, "deleted"));
        await writeFile(
            join(root, "deleted", `${old}.json`),
            JSON.stringify({ workId: old, deletedAt: 1 }),
        );
        // The tombstone under the pre-workspace id does not block the scoped record.
        assert.equal(
            await service.onLaunch({
                workspace: "/ws/a",
                parentSessionId: asSessionId("p"),
                parentToolCallId: "tc",
                childSessionId: asSessionId("c"),
                agentType: "e",
            }),
            workIdForSource(source, "/ws/a"),
        );
        assert.equal((await service.store.list()).length, 1);

        // A tombstone under the scoped id does block it.
        const scoped = workIdForSource(source, "/ws/a");
        await writeFile(
            join(root, "deleted", `${scoped}.json`),
            JSON.stringify({
                workId: scoped,
                sourceEventId: source,
                workspace: "/ws/a",
                deletedAt: 1,
            }),
        );
        assert.equal(
            await service.onLaunch({
                workspace: "/ws/a",
                parentSessionId: asSessionId("p"),
                parentToolCallId: "tc",
                childSessionId: asSessionId("c2"),
                agentType: "e",
            }),
            undefined,
        );
    });
});

it("isolates notice reply holds when session ids match across workspaces", async (t) => {
    await withService(t, async (service) => {
        service.onNoticeRunStart("w-a", asSessionId("shared"), "/ws/a");
        assert.equal(service.controller.isHoldingReplies("shared", "/ws/a"), true);
        assert.equal(service.controller.isHoldingReplies("shared", "/ws/b"), false);
        service.onNoticeRunRelease("w-a", asSessionId("shared"));
        assert.equal(service.controller.isHoldingReplies("shared", "/ws/a"), false);
    });
});

it("does not let a deleted id reach another workspace's record", async (t) => {
    await withService(t, async (service) => {
        const source = sourceEventIdFor("p", "tc");
        const a = await service.controller.start({
            sourceEventId: source,
            workspace: "/ws/a",
            parentSessionId: "p",
            childSessionId: "child-a",
            agentType: "e",
            title: "a",
        });
        const b = await service.controller.start({
            sourceEventId: source,
            workspace: "/ws/b",
            parentSessionId: "p",
            childSessionId: "child-b",
            agentType: "e",
            title: "b",
        });
        await service.controller.settle({
            workId: a.workId,
            outcome: "completed",
            resultText: "a",
            parentWillReply: false,
        });
        assert.equal((await service.delete(a.workId)).outcome, "deleted");
        assert.equal((await service.get(a.workId)).work, null);
        // The tombstone owns the id: a notice for it never reaches the other project.
        assert.deepEqual(await service.beginParentNotice(a.workId, false), {
            mode: "skip",
        });
        assert.equal((await service.store.get(b.workId))?.status, "running");
        assert.equal((await service.store.get(b.workId))?.parentNotice, undefined);
    });
});

it("keeps a deleted source deleted when it is replayed", async (t) => {
    await withService(t, async (service) => {
        const source = sourceEventIdFor("p", "tc");
        const work = await service.controller.start({
            sourceEventId: source,
            workspace: "/ws/a",
            parentSessionId: "p",
            childSessionId: "c",
            agentType: "e",
            title: "a",
        });
        await service.controller.settle({
            workId: work.workId,
            outcome: "completed",
            resultText: "answer",
            parentWillReply: false,
        });
        assert.equal((await service.delete(work.workId)).outcome, "deleted");

        const replayed = await service.onLaunch({
            workspace: "/ws/a",
            parentSessionId: asSessionId("p"),
            parentToolCallId: "tc",
            childSessionId: asSessionId("c2"),
            agentType: "e",
        });
        assert.equal(replayed, undefined);
        assert.equal((await service.store.list()).length, 0);
    });
});

it("addresses a record without workspace attribution by its plain source id only", async (t) => {
    await withService(t, async (service) => {
        const workId = await service.onLaunch({
            parentSessionId: asSessionId("p"),
            parentToolCallId: "tc",
            childSessionId: asSessionId("c"),
            agentType: "e",
        });
        assert.equal(workId, workIdForSource(sourceEventIdFor("p", "tc")));
        assert.ok(workId);
        assert.equal(await service.store.resolveId(workId), workId);
        // A composite id computed with some workspace never steals this record.
        assert.equal(
            await service.store.resolveId(
                workIdForSource(sourceEventIdFor("p", "tc"), "/ws/other"),
            ),
            undefined,
        );
        assert.equal((await service.get(workId)).work?.workId, workId);
    });
});

it("routes delivery by workspace when the workspace is known", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "taco-work-identity-"));
    const calls: { sessionId: string; workspace?: string }[] = [];
    const imWorkspace = makeImCwd("chan", "peer", "chat");
    const service = new WorkService({
        root,
        instanceId: "i",
        channels,
        resolveRoute: (sessionId, workspace) => {
            calls.push({ sessionId, workspace });
            return workspace === imWorkspace
                ? { channelId: "chan", peerId: "peer", chatId: "chat" }
                : undefined;
        },
    });
    t.after(async () => {
        service.stop();
        await rm(root, { recursive: true, force: true });
    });

    const parent = asSessionId("p-im");
    const workId = await service.onLaunch({
        workspace: imWorkspace,
        parentSessionId: parent,
        parentToolCallId: "tc",
        childSessionId: asSessionId("c"),
        agentType: "e",
    });
    assert.ok(workId);
    assert.deepEqual(calls.at(-1), { sessionId: "p-im", workspace: imWorkspace });
    assert.deepEqual((await service.store.get(workId))?.deliveryTarget, {
        channelId: "chan",
        peerId: "peer",
        chatId: "chat",
        bindingId: "binding-1",
    });

    await service.onSettle(workId, parent, {
        outcome: "completed",
        resultText: "done",
        partial: false,
    });
    assert.deepEqual(calls.at(-1), { sessionId: "p-im", workspace: imWorkspace });

    // A plain filesystem workspace never degrades to a bare session-id lookup.
    await service.onLaunch({
        workspace: "/ws/plain",
        parentSessionId: asSessionId("p-plain"),
        parentToolCallId: "tc",
        childSessionId: asSessionId("c2"),
        agentType: "e",
    });
    assert.deepEqual(calls.at(-1), { sessionId: "p-plain", workspace: "/ws/plain" });
});
