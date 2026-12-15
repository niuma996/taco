import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { RPC } from "@taco-ai/protocol";
import { Type } from "typebox";
import type { TacoToolContext } from "../../src/tools/context.ts";
import { defineSelfRpcTool, jsonResult, textResult } from "../../src/tools/defineTool.ts";
import { invokeTool } from "../_helpers/invokeTool.ts";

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
