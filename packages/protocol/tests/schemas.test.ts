import { strict as assert } from "node:assert";
import { describe, it, test } from "node:test";
import { Check } from "typebox/value";
import { isValidBotAvatar, parseBotAvatar } from "../src/index.js";
import * as protocol from "../src/index.ts";
import { rpcContract, rpcSchemas, WORK_KINDS } from "../src/index.ts";

describe("botAvatar", () => {
    describe("parseBotAvatar", () => {
        it("parses valid morph:<shape>:<color> specs", () => {
            assert.deepEqual(parseBotAvatar("morph:orb:ink"), { shape: "orb", color: "ink" });
            assert.deepEqual(parseBotAvatar("morph:rounded-hex:aurora"), {
                shape: "rounded-hex",
                color: "aurora",
            });
        });

        it("rejects malformed morph specs, legacy strings, and data URLs", () => {
            for (const bad of [
                "",
                "crown",
                "🤖",
                "morph:",
                "morph:orb",
                "morph:orb:ink:extra",
                "morph:Orb:ink",
                "morph:1orb:ink",
                "morph:orb:ink!",
                "data:image/png;base64,AAAA",
            ]) {
                assert.equal(parseBotAvatar(bad), undefined, `expected undefined for ${bad}`);
            }
        });
    });

    describe("isValidBotAvatar", () => {
        it("accepts empty string, morph specs, and raster data URLs", () => {
            for (const good of [
                "",
                "morph:orb:ink",
                "morph:hexagon:amber",
                "data:image/png;base64,iVBORw0KGgo=",
                "data:image/webp;base64,UklGRh4=",
                "data:image/jpeg;base64,/9j/4AAQ",
                "data:image/gif;base64,R0lGODlh",
            ]) {
                assert.equal(isValidBotAvatar(good), true, `expected valid for ${good}`);
            }
        });

        it("rejects short strings, SVG data URLs, malformed morph strings, and overly long non-image strings", () => {
            for (const bad of [
                "crown",
                "sparkles",
                "🤖",
                "data:image/svg+xml;base64,PHN2Zz4=",
                "data:text/plain;base64,SGVsbG8=",
                "morph:invalid",
                "morph:orb:ink:extra",
                "a-very-long-arbitrary-string",
                `data:image/png;base64,${"A".repeat(270_000)}`,
            ]) {
                assert.equal(
                    isValidBotAvatar(bad),
                    false,
                    `expected invalid for ${bad.slice(0, 40)}`,
                );
            }
        });
    });
});

describe("git", () => {
    test("Git schemas are exported and shared with workspace-routed contract rows", () => {
        const schemas = {
            gitInspect: protocol.gitInspectSchema,
            gitInit: protocol.gitInitSchema,
            worktreeList: protocol.worktreeListSchema,
            worktreeCreate: protocol.worktreeCreateSchema,
            worktreeRemove: protocol.worktreeRemoveSchema,
            worktreeCleanup: protocol.worktreeCleanupSchema,
        };
        for (const key of Object.keys(schemas) as (keyof typeof schemas)[]) {
            assert.equal(protocol.rpcSchemas[key], schemas[key]);
            assert.equal(protocol.rpcContract[key].scope, "workspace");
            assert.equal(protocol.rpcContract[key].routeParam, "workspace");
        }
    });

    test("create accepts optional head/default base and rejects malformed or extra params", () => {
        const params = { workspace: "/project", name: "feature" };
        for (const base of [undefined, "head", "default"]) {
            assert.equal(Check(protocol.worktreeCreateSchema, { ...params, base }), true);
        }
        for (const invalid of [
            { ...params, base: "main" },
            { ...params, name: "" },
            { ...params, name: "a".repeat(81) },
            { ...params, force: true },
            { name: "feature" },
            { ...params, workspace: 42 },
        ])
            assert.equal(Check(protocol.worktreeCreateSchema, invalid), false);
    });

    test("remove requires workspace and path without force or branch options", () => {
        const params = { workspace: "/project", path: "/worktrees/feature" };
        assert.equal(Check(protocol.worktreeRemoveSchema, params), true);
        assert.equal(
            Check(protocol.worktreeRemoveSchema, { ...params, forgetMissing: true }),
            true,
        );
        assert.equal(
            Check(protocol.worktreeRemoveSchema, { ...params, forgetMissing: "yes" }),
            false,
        );
        for (const invalid of [
            { workspace: params.workspace },
            { path: params.path },
            { ...params, path: "" },
            { ...params, force: true },
            { ...params, branch: "feature" },
        ])
            assert.equal(Check(protocol.worktreeRemoveSchema, invalid), false);
    });

    test("cleanup accepts bounded positive thresholds only", () => {
        assert.equal(Check(protocol.worktreeCleanupSchema, { workspace: "/project" }), true);
        assert.equal(
            Check(protocol.worktreeCleanupSchema, {
                workspace: "/project",
                maxAgeDays: 14,
                maxCount: 15,
            }),
            true,
        );
        for (const invalid of [
            { workspace: "/project", maxAgeDays: 0 },
            { workspace: "/project", maxCount: 0 },
            { workspace: "/project", maxAgeDays: 1.5 },
            { workspace: "/project", maxCount: 10001 },
            { workspace: "/project", force: true },
        ])
            assert.equal(Check(protocol.worktreeCleanupSchema, invalid), false);
    });
});

describe("subagentPush", () => {
    test("started is a distinct push with a required run identity", () => {
        assert.equal(protocol.PushMethods.SubagentStarted, "subagent.started");
        const schema = protocol.pushSchemas[protocol.PushMethods.SubagentStarted];
        const params = {
            parentSessionId: "parent",
            parentToolCallId: "original-spawn",
            subSessionId: "child",
            agentType: "reviewer",
            runId: "run-new",
            startedAt: 1_000,
        };
        assert.equal(Check(schema, params), true);
        for (const key of Object.keys(params)) {
            const missing: Record<string, unknown> = { ...params };
            delete missing[key];
            assert.equal(Check(schema, missing), false, key);
            assert.equal(Check(schema, { ...params, [key]: "" }), false, key);
        }
    });

    test("spawned and settled schemas remain compatible with events without runId", () => {
        assert.ok(protocol.pushSchemas, "subagent push schemas must be exported");
        const params = {
            parentSessionId: "parent",
            parentToolCallId: "original-spawn",
            subSessionId: "child",
            agentType: "reviewer",
        };
        for (const runId of [undefined, "run-1"]) {
            assert.equal(
                Check(protocol.pushSchemas[protocol.PushMethods.SubagentSpawned], {
                    ...params,
                    runId,
                    startedAt: 1_000,
                }),
                true,
            );
            for (const outcome of ["completed", "error", "aborted"])
                assert.equal(
                    Check(protocol.pushSchemas[protocol.PushMethods.SubagentSettled], {
                        ...params,
                        outcome,
                        runId,
                        startedAt: 1_000,
                        settledAt: 2_000,
                    }),
                    true,
                );
        }
    });
});

describe("work", () => {
    test("work controls remain process-scoped methods", () => {
        // Wire names live in the RPC table asserted by packages/shared; this file
        // pins only the dispatch scope contract.
        assert.equal(rpcContract.workCancel.scope, "process");
        assert.equal(rpcContract.workDelete.scope, "process");
    });

    test("cancellation requires an attempt identity and both controls reject path-like Work ids", () => {
        assert.ok(rpcSchemas.workCancel, "cancellation must declare its schema");
        assert.ok(rpcSchemas.workDelete, "deletion must declare its schema");
        assert.equal(Check(rpcSchemas.workCancel, { workId: "w-1", attemptId: "attempt-1" }), true);
        for (const attemptId of [undefined, "", 12]) {
            assert.equal(Check(rpcSchemas.workCancel, { workId: "w-1", attemptId }), false);
        }
        assert.equal(Check(rpcSchemas.workDelete, { workId: "w-1" }), true);
        for (const workId of ["", "../escape", "a/b", 12]) {
            assert.equal(Check(rpcSchemas.workCancel, { workId, attemptId: "a" }), false);
            assert.equal(Check(rpcSchemas.workDelete, { workId }), false);
        }
    });

    test("queued intents cancel by queue revision without a fabricated attempt id", () => {
        const queueId = `q-${"a".repeat(32)}`;
        assert.equal(rpcContract.workQueueCancel.scope, "process");
        assert.equal(Check(rpcSchemas.workQueueCancel, { queueId, revision: 0 }), true);
        for (const params of [
            { queueId },
            { queueId, revision: -1 },
            { queueId: "../escape", revision: 0 },
        ]) {
            assert.equal(Check(rpcSchemas.workQueueCancel, params), false);
        }
        assert.ok(WORK_KINDS.includes("inbound"));
    });
});
