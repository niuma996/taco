import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { describe, it, test } from "node:test";
import { RPC } from "@taco-ai/protocol";
import { Type } from "typebox";
import type { TacoToolContext } from "../../src/tools/context.ts";
import { defineSelfRpcTool, jsonResult, textResult } from "../../src/tools/defineTool.ts";
import { statPathTarget } from "../../src/tools/pathTarget.ts";
import { invokeTool } from "../_helpers/invokeTool.ts";

describe("defineTool", () => {
    describe("defineTool helpers", () => {
        it("textResult and jsonResult build the pi envelope", () => {
            assert.deepEqual(textResult("hi", { a: 1 }), {
                content: [{ type: "text", text: "hi" }],
                details: { a: 1 },
            });
            assert.deepEqual(jsonResult({ ok: true }), {
                content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
                details: { ok: true },
            });
        });

        it("defineSelfRpcTool injects the actor and renders the result", async () => {
            const tool = defineSelfRpcTool<"jobs.get", { id: string }>({
                name: "jobsGet",
                summary: "get a job",
                mutates: false,
                schema: Type.Object({ id: Type.String() }),
                rpcMethod: RPC.jobsGet,
                buildParams: (input) => ({ id: input.id }),
                render: (input, result) => (result.job ? "found" : `missing ${input.id}`),
            });
            let seen: unknown;
            const ctx = {
                workspace: "/tmp/ws",
                actor: { kind: "ide", workspace: "/tmp/ws" },
                call: async (_method: string, _workspace: string, params: unknown) => {
                    seen = params;
                    return { job: null };
                },
            } as unknown as TacoToolContext;
            const result = await invokeTool(tool, { id: "job-1" }, ctx);
            assert.deepEqual(seen, { id: "job-1", actor: { kind: "ide", workspace: "/tmp/ws" } });
            assert.deepEqual(result.content, [{ type: "text", text: "missing job-1" }]);
        });

        it("defineSelfRpcTool refuses a context without a dispatcher", async () => {
            const tool = defineSelfRpcTool<"jobs.list", Record<string, never>>({
                name: "jobsList",
                summary: "list jobs",
                mutates: false,
                schema: Type.Object({}),
                rpcMethod: RPC.jobsList,
                buildParams: () => ({}),
                render: () => "",
            });
            await assert.rejects(
                () => invokeTool(tool, {}, { workspace: "/tmp/ws" }),
                /no self-RPC dispatcher/,
            );
        });
    });
});

describe("pathTarget", () => {
    function fixture(t: TestContext): string {
        const dir = mkdtempSync(join(tmpdir(), "taco-path-target-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        return dir;
    }

    test("classifies a directory", async (t) => {
        const dir = fixture(t);
        assert.deepEqual(await statPathTarget(dir), { kind: "directory", root: dir });
    });

    test("classifies a file with its parent as search root", async (t) => {
        const dir = fixture(t);
        mkdirSync(join(dir, "src"));
        writeFileSync(join(dir, "src", "one.ts"), "needle\n");
        assert.deepEqual(await statPathTarget(join(dir, "src", "one.ts")), {
            kind: "file",
            root: join(dir, "src"),
            name: "one.ts",
        });
    });

    test("rejects a missing path with an actionable message", async (t) => {
        const dir = fixture(t);
        await assert.rejects(statPathTarget(join(dir, "missing")), /path does not exist/);
    });

    test("rejects a non-directory non-file (FIFO) instead of treating it as a directory", async (t) => {
        const dir = fixture(t);
        const fifo = join(dir, "pipe");
        if (process.platform === "win32" || spawnSync("mkfifo", [fifo]).status !== 0) {
            t.skip("mkfifo unavailable");
            return;
        }
        await assert.rejects(statPathTarget(fifo), /not a regular file or directory/);
    });

    test("follows a symlink to a directory", async (t) => {
        const dir = fixture(t);
        mkdirSync(join(dir, "real"));
        symlinkSync(join(dir, "real"), join(dir, "link"));
        const target = await statPathTarget(join(dir, "link"));
        assert.equal(target.kind, "directory");
    });

    test("follows a symlink to a file", async (t) => {
        const dir = fixture(t);
        writeFileSync(join(dir, "real.ts"), "needle\n");
        symlinkSync(join(dir, "real.ts"), join(dir, "link.ts"));
        const target = await statPathTarget(join(dir, "link.ts"));
        assert.equal(target.kind, "file");
    });

    test("rejects a broken symlink as missing", async (t) => {
        const dir = fixture(t);
        symlinkSync(join(dir, "nope"), join(dir, "broken"));
        await assert.rejects(statPathTarget(join(dir, "broken")), /path does not exist/);
    });
});
