/**
 * SessionFacts helpers — hide-from-list classification and the pi-harness
 * atomic create (`initialValues`) / streaming `repo.inspect` contract.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import { JsonlSessionRepo, setValue, uuidv7 } from "../../src/runtime/pi/values.ts";
import {
    isHiddenSubagentSession,
    resolveParentDepth,
    SESSION_FACTS,
    type SessionFacts,
    writeSessionFacts,
} from "../../src/runtime/session/sessionFacts.ts";

describe("isHiddenSubagentSession", () => {
    it("hides only when a parent shows up somewhere", () => {
        const cases: Array<{
            label: string;
            facts: SessionFacts;
            headerParentSessionId?: string;
            hidden: boolean;
        }> = [
            { label: "explicit subagent fact", facts: { kind: "subagent" }, hidden: true },
            {
                label: "explicit subagent fact + header parent",
                facts: { kind: "subagent" },
                headerParentSessionId: "parent-id",
                hidden: true,
            },
            {
                label: "labelled main + header parent",
                facts: { kind: "main" },
                headerParentSessionId: "parent-id",
                hidden: false,
            },
            { label: "labelled main", facts: { kind: "main" }, hidden: false },
            {
                label: "header parentSessionId with kind absent",
                facts: {},
                headerParentSessionId: "parent-id",
                hidden: true,
            },
            {
                label: "facts parentSessionId with kind absent",
                facts: { parentSessionId: "parent-id" },
                hidden: true,
            },
            { label: "no parent anywhere — legacy user session", facts: {}, hidden: false },
            { label: "agentType only", facts: { agentType: "explorer" }, hidden: false },
        ];
        for (const { label, facts, headerParentSessionId, hidden } of cases) {
            assert.equal(isHiddenSubagentSession(facts, headerParentSessionId), hidden, label);
        }
    });
});

describe("resolveParentDepth", () => {
    it("returns the stored depth when present", () => {
        assert.equal(resolveParentDepth({ depth: 2 }, {}), 2);
        assert.equal(resolveParentDepth({ kind: "subagent", depth: 1 }, {}), 1);
    });

    it("defaults a facts-less user session to 0 without treating it as broken", () => {
        assert.equal(resolveParentDepth({}, { parentSessionId: "main" }), 0);
        assert.equal(resolveParentDepth({ kind: "main" }, {}), 0);
    });

    it("defaults a subagent-looking parent with no depth to 0", () => {
        assert.equal(resolveParentDepth({ kind: "subagent" }, {}), 0);
        assert.equal(resolveParentDepth({ parentSessionId: "p" }, {}), 0);
    });
});

describe("SESSION_FACTS / repo.inspect contract", () => {
    const dirs: string[] = [];
    afterEach(() => {
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
        dirs.length = 0;
    });

    it("persists initialValues atomically on create and reads them back via repo.inspect", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "taco-facts-cwd-"));
        const sessionsRoot = mkdtempSync(join(tmpdir(), "taco-facts-sessions-"));
        dirs.push(cwd, sessionsRoot);
        const env = new NodeExecutionEnv({ cwd });
        const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
        const id = uuidv7();
        const session = await repo.create(
            {
                id,
                cwd,
                parentSessionId: "parent-1",
                initialValues: [
                    setValue(SESSION_FACTS, {
                        kind: "subagent",
                        agentType: "explorer",
                        depth: 1,
                        parentSessionId: "parent-1",
                    }),
                ],
            },
            harnessContext,
        );
        const meta = session.metadata;
        await session.close(harnessContext);

        const inspected = await repo.inspect(meta, { values: [SESSION_FACTS] }, harnessContext);
        const facts = inspected.getValue(SESSION_FACTS);
        assert.equal(facts?.kind, "subagent");
        assert.equal(facts?.agentType, "explorer");
        assert.equal(facts?.depth, 1);
        assert.equal(facts?.parentSessionId, "parent-1");
    });

    it("reads facts written after create and counts message records via repo.inspect", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "taco-facts-cwd-"));
        const sessionsRoot = mkdtempSync(join(tmpdir(), "taco-facts-sessions-"));
        dirs.push(cwd, sessionsRoot);
        const env = new NodeExecutionEnv({ cwd });
        const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
        const session = await repo.create({ id: uuidv7(), cwd }, harnessContext);
        const meta = session.metadata;
        await writeSessionFacts(session, { kind: "main", depth: 0 });
        const branch = await session.createBranch("main", null, harnessContext);
        for (const content of ["one", "two", "three"]) {
            await branch.appendMessage({ role: "user", content, timestamp: 1 }, harnessContext);
        }
        await session.close(harnessContext);

        const inspected = await repo.inspect(
            meta,
            { values: [SESSION_FACTS], includeMessageStats: true },
            harnessContext,
        );
        assert.equal(inspected.getValue(SESSION_FACTS)?.kind, "main");
        assert.equal(inspected.messageCount, 3);
        assert.equal(typeof inspected.activityAt, "number");
    });

    it("repo.inspect returns undefined activityAt for message-less sessions, takes max out-of-order timestamp, and honors batch op:delete", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "taco-facts-cwd-"));
        const sessionsRoot = mkdtempSync(join(tmpdir(), "taco-facts-sessions-"));
        dirs.push(cwd, sessionsRoot);
        const env = new NodeExecutionEnv({ cwd });
        const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });

        const emptySession = await repo.create({ id: uuidv7(), cwd }, harnessContext);
        const emptyMeta = emptySession.metadata;
        await emptySession.close(harnessContext);

        const emptyInspected = await repo.inspect(
            emptyMeta,
            { values: [SESSION_FACTS], includeMessageStats: true },
            harnessContext,
        );
        assert.equal(emptyInspected.messageCount, 0);
        assert.equal(emptyInspected.activityAt, undefined);

        const session = await repo.create({ id: uuidv7(), cwd }, harnessContext);
        const meta = session.metadata;
        await session.close(harnessContext);

        // Append out-of-order messages, a newer compaction row (ignored for activityAt),
        // and a batch array line that writes then deletes SESSION_FACTS.
        const lines = [
            readFileSync(meta.path, "utf8").trimEnd(),
            JSON.stringify({
                kind: "entry",
                id: "e1",
                parentId: null,
                seq: 1,
                timestamp: 5_000,
                type: "message",
                message: { role: "user", content: [{ type: "text", text: "newer" }] },
            }),
            JSON.stringify({
                kind: "entry",
                id: "e2",
                parentId: "e1",
                seq: 2,
                timestamp: 1_000,
                type: "message",
                message: { role: "assistant", content: [{ type: "text", text: "older" }] },
            }),
            JSON.stringify({
                kind: "entry",
                id: "e3",
                parentId: "e2",
                seq: 3,
                timestamp: 9_000,
                type: "compaction",
                summary: "x",
            }),
            JSON.stringify([
                {
                    kind: "value",
                    namespace: SESSION_FACTS.namespace,
                    key: SESSION_FACTS.key,
                    op: "set",
                    value: { kind: "subagent", agentType: "explorer" },
                },
                {
                    kind: "value",
                    namespace: SESSION_FACTS.namespace,
                    key: SESSION_FACTS.key,
                    op: "delete",
                },
            ]),
        ];
        writeFileSync(meta.path, `${lines.join("\n")}\n`, "utf8");

        const inspected = await repo.inspect(
            meta,
            { values: [SESSION_FACTS], includeMessageStats: true },
            harnessContext,
        );
        assert.equal(inspected.format, "v4");
        assert.equal(inspected.messageCount, 2);
        assert.equal(inspected.activityAt, 5_000);
        assert.equal(inspected.getValue(SESSION_FACTS), undefined);
    });

    it("repo.list + repo.inspect leave legacy v3 bytes untouched and reject unknown v5 headers without mutation", async () => {
        const cwd = mkdtempSync(join(tmpdir(), "taco-meta-cwd-"));
        const sessionsRoot = mkdtempSync(join(tmpdir(), "taco-meta-sessions-"));
        dirs.push(cwd, sessionsRoot);
        const env = new NodeExecutionEnv({ cwd });
        const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });

        // Create a real v4 session to learn the repo's exact storage directory.
        const seed = await repo.create({ id: uuidv7(), cwd }, harnessContext);
        const sessionDir = join(seed.metadata.path, "..");
        await seed.close(harnessContext);

        const v3Path = join(sessionDir, "legacy-v3.jsonl");
        const v3Content = `${JSON.stringify({
            type: "session",
            version: 3,
            id: "s-v3",
            timestamp: "2026-08-13T16:17:40.770Z",
            cwd,
        })}\n${JSON.stringify({
            type: "message",
            id: "m1",
            parentId: null,
            timestamp: "2026-08-13T16:18:00.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "yo" }] },
        })}\n`;
        writeFileSync(v3Path, v3Content, "utf8");
        const beforeBytes = readFileSync(v3Path);

        const listed = await repo.list({ cwd }, harnessContext);
        const v3Meta = listed.find((m) => m.id === "s-v3");
        assert.ok(v3Meta, "legacy v3 session must appear in repo.list");

        const v3 = await repo.inspect(v3Meta, { includeMessageStats: true }, harnessContext);
        assert.equal(v3.format, "v3-legacy");
        assert.equal(v3.activityAt, Date.parse("2026-08-13T16:18:00.000Z"));
        assert.equal(v3.messageCount, 1);
        assert.deepEqual(
            readFileSync(v3Path),
            beforeBytes,
            "list + inspect must not modify legacy v3 bytes on disk",
        );

        const v5Path = join(sessionDir, "future-v5.jsonl");
        const v5Content = `${JSON.stringify({
            v: 5,
            kind: "header",
            id: "s-v5",
            createdAt: 1,
            storageVersion: 1,
            cwd,
        })}\n`;
        writeFileSync(v5Path, v5Content, "utf8");
        const v5Before = readFileSync(v5Path);

        await assert.rejects(
            () =>
                repo.inspect(
                    {
                        id: "s-v5",
                        createdAt: 1,
                        modifiedAt: 1,
                        storageVersion: 1,
                        cwd,
                        path: v5Path,
                    },
                    { includeMessageStats: true },
                    harnessContext,
                ),
            /invalid header/i,
        );
        assert.deepEqual(
            readFileSync(v5Path),
            v5Before,
            "rejecting an unknown v5 header must not mutate the file",
        );
    });
});
