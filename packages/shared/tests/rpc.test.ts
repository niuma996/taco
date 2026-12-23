import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RpcContractKey } from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    ErrorCodes,
    JsonRpcErrorCodes,
    RPC,
    readValidationIssues,
    rpcContract,
    rpcSchemas,
} from "@taco-ai/protocol";
import type { RpcDispatch } from "../contractDispatch.js";
import { describeRpcError, formatValidationIssue, formatValidationIssues } from "../rpcError.js";
import { RPC as RPC2 } from "../rpcMethods.js";
import { createTypedRpc } from "../typedRpc.js";

describe("rpcContract", () => {
    const contractKeys = Object.keys(rpcContract) as RpcContractKey[];
    const wireNames = Object.values(RPC);

    test("every contract key has a params schema", () => {
        for (const key of contractKeys) {
            assert.ok(rpcSchemas[key], `missing schema for ${key}`);
        }
    });

    test("the schema table has no key the contract table lacks", () => {
        // The compile-time assertion covers the other direction; this catches a
        // schema left behind after a method was renamed or removed.
        const schemaKeys = Object.keys(rpcSchemas);
        const orphans = schemaKeys.filter((key) => !contractKeys.includes(key as RpcContractKey));
        assert.deepEqual(orphans, [], `schemas without a contract row: ${orphans.join(", ")}`);
    });

    test("wire method names are unique", () => {
        const seen = new Set<string>();
        for (const name of wireNames) {
            assert.equal(seen.has(name), false, `duplicate wire name: ${name}`);
            seen.add(name);
        }
    });

    test("wire method names follow the namespace.action convention", () => {
        for (const name of wireNames) {
            // `initialize` is the bootstrap method and carries no namespace.
            if (name === "initialize") continue;
            const parts = name.split(".");
            assert.ok(parts.length >= 2, `${name} is not namespace.action`);
            // Every segment after the namespace is camelCase — no underscores.
            for (const segment of parts.slice(1)) {
                assert.equal(segment.includes("_"), false, `${name} has an underscored segment`);
            }
        }
    });

    test("the constant key mirrors the wire name's casing", () => {
        // `skills.content` predates the convention and keeps its singular key;
        // renaming it would break the wire contract for no gain.
        const exceptions = new Set(["skillContent"]);
        for (const key of contractKeys) {
            if (exceptions.has(key)) continue;
            const wire = RPC[key];
            const camel = wire
                .split(".")
                .map((segment, index) =>
                    index === 0 ? segment : segment.charAt(0).toUpperCase() + segment.slice(1),
                )
                .join("");
            assert.equal(key, camel, `${key} does not mirror ${wire}`);
        }
    });

    test("typed request builder preserves wire names and payloads", async () => {
        const { createRpcRequest, asWorkspaceId } = await import("@taco-ai/protocol");
        const params = { workspace: asWorkspaceId("/w"), initialPrompt: "hello" };
        assert.deepEqual(createRpcRequest("1", RPC.sessionCreate, params), {
            jsonrpc: "2.0",
            id: "1",
            method: "session.create",
            params,
        });
        assert.equal(
            JSON.stringify(createRpcRequest("2", RPC.workspaceList, undefined)),
            '{"jsonrpc":"2.0","id":"2","method":"workspace.list"}',
        );
    });

    test("workspace route fields are declared by contract rows and exist in their schemas", () => {
        for (const key of contractKeys) {
            const row = rpcContract[key];
            const routeParam = Reflect.get(row, "routeParam");
            if (row.scope === "process") {
                assert.equal(routeParam, undefined, `${key} has no transport workspace route`);
                continue;
            }
            const expected = [
                "workspaceEnsure",
                "workspaceDispose",
                "workspaceCleanupPreview",
                "workspaceCleanup",
            ].includes(key)
                ? "cwd"
                : "workspace";
            assert.equal(routeParam, expected, `${key} route field`);
            const schema = rpcSchemas[key] as {
                properties?: Record<string, unknown>;
                anyOf?: Array<{ properties?: Record<string, unknown> }>;
            };
            const variants = schema.anyOf ?? [schema];
            assert.ok(
                variants.every((variant) => variant.properties?.[routeParam]),
                `${key} schema must carry its route`,
            );
        }
    });
});

describe("rpcError", () => {
    const issues = [
        {
            path: ["job", "id"],
            message: "Expected string",
            schema: "/properties/job/properties/id/type",
        },
        { path: [], message: "Expected object", schema: "/type" },
    ];

    test("validation issues render as field paths with reasons", () => {
        assert.equal(formatValidationIssue(issues[0]), "/job/id: Expected string");
        assert.equal(formatValidationIssue(issues[1]), "(root): Expected object");
        assert.equal(
            formatValidationIssues(issues),
            "/job/id: Expected string; (root): Expected object",
        );
    });

    test("an invalid_params error keeps the server message and appends the issues", () => {
        const message = describeRpcError(ErrorCodes.InvalidParams, "parameter validation failed", {
            issues,
        });
        assert.equal(
            message,
            "parameter validation failed: /job/id: Expected string; (root): Expected object",
        );
    });

    test("other error codes keep the server wording", () => {
        assert.equal(
            describeRpcError(ErrorCodes.NotFound, "session not found", { issues }),
            "session not found",
        );
    });

    test("an invalid_params error without issues keeps the server wording", () => {
        assert.equal(
            describeRpcError(ErrorCodes.InvalidParams, "parameter validation failed", undefined),
            "parameter validation failed",
        );
        assert.equal(
            describeRpcError(ErrorCodes.InvalidParams, "parameter validation failed", {
                issues: [],
            }),
            "parameter validation failed",
        );
    });

    test("the reader rejects payloads it cannot trust", () => {
        assert.equal(readValidationIssues(undefined), undefined);
        assert.equal(readValidationIssues("nope"), undefined);
        assert.equal(readValidationIssues({ issues: "nope" }), undefined);
        assert.equal(readValidationIssues({ issues: [] }), undefined);
        assert.equal(readValidationIssues({ issues: [{ message: 42 }] }), undefined);
        assert.equal(readValidationIssues({ issues: [{ path: [1], message: "x" }] })?.length, 1);
    });

    test("a rejected call surfaces the issue details in the error message", async () => {
        const { FrameDispatcher, RpcRemoteError } = await import("../dispatcher.js");
        const dispatcher = new FrameDispatcher();
        const pending = dispatcher.registerPending("call-1");
        dispatcher.handleFrame({
            jsonrpc: "2.0",
            id: "call-1",
            error: {
                code: JsonRpcErrorCodes.InvalidParams,
                message: "parameter validation failed",
                data: { code: ErrorCodes.InvalidParams, issues },
            },
        });
        await assert.rejects(pending, (err: unknown) => {
            assert.ok(err instanceof RpcRemoteError);
            assert.equal(err.code, ErrorCodes.InvalidParams);
            assert.equal(
                err.message,
                "parameter validation failed: /job/id: Expected string; (root): Expected object",
            );
            return true;
        });
    });
});

describe("typedRpc", () => {
    interface Call {
        method: string;
        workspace?: string;
        params: unknown;
        process: boolean;
    }

    function mock(): { dispatch: RpcDispatch; calls: Call[] } {
        const calls: Call[] = [];
        const dispatch: RpcDispatch = {
            call: async (method, workspace, params) => {
                calls.push({ method, workspace, params, process: false });
                return undefined as never;
            },
            callProcess: async (method, params) => {
                calls.push({ method, params, process: true });
                return undefined as never;
            },
        };
        return { dispatch, calls };
    }

    const TYPED_KEYS = (Object.keys(rpcContract) as RpcContractKey[]).filter(
        (key) => !key.startsWith("jobs") && key !== "configPatch",
    );

    test("worktree management methods route by workspace and preserve optional base and results", async () => {
        const { dispatch, calls } = mock();
        const created = {
            path: "/worktrees/feature",
            branch: "feature",
            headOid: null,
            managed: true as const,
        };
        const removed = { path: created.path, branch: created.branch, removed: true as const };
        dispatch.call = async (method, workspace, params) => {
            calls.push({ method, workspace, params, process: false });
            return (method === RPC2.worktreeCreate ? created : removed) as never;
        };
        const rpc = createTypedRpc(dispatch);
        const workspace = asWorkspaceId("/project/sub");
        for (const base of [undefined, "head", "default"] as const) {
            const params = { workspace, name: "feature", ...(base ? { base } : {}) };
            assert.equal(await rpc.worktreeCreate(params), created);
            assert.deepEqual(calls.at(-1), {
                method: "worktree.create",
                workspace,
                params,
                process: false,
            });
        }
        const params = { workspace, path: created.path };
        assert.equal(await rpc.worktreeRemove(params), removed);
        assert.deepEqual(calls.at(-1), {
            method: "worktree.remove",
            workspace,
            params,
            process: false,
        });
    });

    test("每个 contract 方法都生成,按 scope 路由并原样透传 params", async () => {
        const { dispatch, calls } = mock();
        const rpc = createTypedRpc(dispatch) as unknown as Record<
            string,
            (p: unknown) => Promise<unknown>
        >;
        assert.deepEqual(Object.keys(rpc).sort(), [...TYPED_KEYS].sort());
        const turnKeys = new Set(["sessionPrompt", "sessionSteer", "sessionFollowUp"]);
        for (const key of TYPED_KEYS) {
            if (turnKeys.has(key)) continue;
            const params = { workspace: "/w", cwd: "/c", marker: key };
            calls.length = 0;
            await rpc[key](params);
            assert.equal(calls.length, 1, key);
            assert.equal(calls[0].method, RPC2[key], key);
            assert.equal(calls[0].params, params, key);
            const isProcess = rpcContract[key].scope === "process";
            assert.equal(calls[0].process, isProcess, key);
            const expectedRoute = isProcess
                ? undefined
                : [
                        "workspaceEnsure",
                        "workspaceDispose",
                        "workspaceCleanupPreview",
                        "workspaceCleanup",
                    ].includes(key)
                  ? "/c"
                  : "/w";
            assert.equal(calls[0].workspace, expectedRoute, key);
        }
    });

    test("无参方法不传参数时帧内 params 为 undefined", async () => {
        const { dispatch, calls } = mock();
        await createTypedRpc(dispatch).settingsGet();
        assert.deepEqual(calls[0], { method: RPC2.settingsGet, params: undefined, process: true });
    });

    test("sessionPrompt 三个参数正确填进 params", async () => {
        const { dispatch, calls } = mock();
        await createTypedRpc(dispatch).sessionPrompt({
            workspace: asWorkspaceId("/w"),
            sessionId: asSessionId("s1"),
            text: "hello",
        });
        assert.equal(calls[0].method, RPC2.sessionPrompt);
        assert.deepEqual(calls[0].params, { workspace: "/w", sessionId: "s1", text: "hello" });
    });

    test("sessionPrompt 透传 images,images 为空数组时不带该字段", async () => {
        const { dispatch, calls } = mock();
        await createTypedRpc(dispatch).sessionPrompt({
            workspace: asWorkspaceId("/w"),
            sessionId: asSessionId("s1"),
            text: "hi",
            images: [{ type: "image", data: "AAA", mimeType: "image/png" }],
        });
        assert.deepEqual(calls[0].params, {
            workspace: "/w",
            sessionId: "s1",
            text: "hi",
            images: [{ type: "image", data: "AAA", mimeType: "image/png" }],
        });

        // Empty array → omit images field (avoids triggering "has image but empty" branch in the protocol layer)
        const { dispatch: d2, calls: c2 } = mock();
        await createTypedRpc(d2).sessionPrompt({
            workspace: asWorkspaceId("/w"),
            sessionId: asSessionId("s1"),
            text: "hi",
            images: [],
            attachments: [],
            uiLocale: undefined,
        });
        assert.deepEqual(c2[0].params, { workspace: "/w", sessionId: "s1", text: "hi" });
    });

    test("sessionSteer / sessionFollowUp 省略空的可选字段", async () => {
        const { dispatch, calls } = mock();
        const rpc = createTypedRpc(dispatch);
        const params = {
            workspace: asWorkspaceId("/w"),
            sessionId: asSessionId("s1"),
            text: "go",
            images: [],
            attachments: ["a"],
        };
        await rpc.sessionSteer(params);
        await rpc.sessionFollowUp(params);
        assert.deepEqual(
            calls.map((c) => [c.method, c.params]),
            [RPC2.sessionSteer, RPC2.sessionFollowUp].map((m) => [
                m,
                { workspace: "/w", sessionId: "s1", text: "go", attachments: ["a"] },
            ]),
        );
    });
});
