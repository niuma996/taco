/**
 * workspace.associations.* handlers — the key scopes and the grant shape.
 *
 * The peer scope is the regression this pins: the schema has always
 * accepted it, the desktop has always offered it, and the handler used to
 * refuse it — so saving a peer-scoped association always failed.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, describe, it } from "node:test";
import { makeImPeerAssociationId, type WorkspaceAssociationKey } from "@taco-ai/protocol";
import { getRegisteredMethod, RpcHandlerError } from "../../../src/server/methodRegistry.ts";
import { registerBuiltinMethods } from "../../../src/server/methods.ts";
import { WorkspaceAssociationStore } from "../../../src/workspace/associationStore.ts";

describe("workspace.associations handlers", () => {
    let home: string;
    let root: string;
    let store: WorkspaceAssociationStore;

    before(() => {
        registerBuiltinMethods();
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    function ctx(params: unknown) {
        return {
            id: "test-id",
            cwd: "/tmp/ws",
            params,
            server: {
                associations: {
                    get: (key: WorkspaceAssociationKey) => store.get(key),
                    set: (key: WorkspaceAssociationKey, write: unknown) =>
                        store.set(key, write as never),
                    resolve: (workspace: string) => store.resolve(workspace as never),
                    broadcastChanged: () => {},
                },
            },
        } as unknown as Parameters<
            NonNullable<ReturnType<typeof getRegisteredMethod>>["handler"]
        >[0];
    }

    async function call(method: string, params: unknown): Promise<unknown> {
        const handler = getRegisteredMethod(method as never);
        assert.ok(handler, method);
        return handler.handler(ctx(params));
    }

    it("accepts a peer-scoped key", async () => {
        home = mkdtempSync(join(tmpdir(), "taco-assoc-peer-"));
        root = mkdtempSync(join(tmpdir(), "taco-assoc-peer-root-"));
        store = new WorkspaceAssociationStore({ home });
        const key = { scope: "peer", id: makeImPeerAssociationId("ch1", "peer1") } as const;

        const result = (await call("workspace.associations.set", { key, roots: [root] })) as {
            roots: string[];
        };
        assert.deepEqual(result.roots, [root]);

        const read = (await call("workspace.associations.get", { key })) as { roots: string[] };
        assert.deepEqual(read.roots, [root]);
    });

    it("rejects an unknown key scope", async () => {
        await assert.rejects(
            () => call("workspace.associations.get", { key: { scope: "nope", id: "x" } }),
            (e: unknown) => e instanceof RpcHandlerError && e.code === "invalid_params",
        );
    });

    it("round-trips the grants of each entry", async () => {
        home = mkdtempSync(join(tmpdir(), "taco-assoc-grants-"));
        root = mkdtempSync(join(tmpdir(), "taco-assoc-grants-root-"));
        store = new WorkspaceAssociationStore({ home });
        const key = { scope: "workspace", id: "/tmp/ws" } as const;

        await call("workspace.associations.set", {
            key,
            entries: [{ path: root, grants: { agents: true, skills: true } }],
        });

        const read = (await call("workspace.associations.get", { key })) as {
            roots: string[];
            entries: { path: string; grants?: { agents?: boolean; skills?: boolean } }[];
        };
        assert.deepEqual(read.roots, [root]);
        assert.deepEqual(read.entries, [{ path: root, grants: { agents: true, skills: true } }]);
    });

    it("refuses a set with neither roots nor entries", async () => {
        await assert.rejects(
            () => call("workspace.associations.set", { key: { scope: "workspace", id: "/w" } }),
            (e: unknown) => e instanceof RpcHandlerError && e.code === "invalid_params",
        );
    });
});
