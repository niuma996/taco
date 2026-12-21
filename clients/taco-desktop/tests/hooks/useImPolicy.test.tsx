import { strict as assert } from "node:assert";
import type { ImPolicyGetResult, ImWorkspacePolicyPatch } from "@taco-ai/protocol";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, it, vi } from "vitest";
import { useImPolicy } from "../../src/hooks/useImPolicy";
import type { TacoClient } from "../../src/lib/clients/tacoClient.ts";
import { invalidateImPolicyQueries } from "../../src/lib/queries/queryClient";
import { queryWrapper } from "../helpers/queryWrapper";

function makeClient(overrides: Partial<TacoClient> = {}): TacoClient {
    return {
        imPolicyGet: vi.fn(async () => {
            const result: ImPolicyGetResult = {
                channelId: "wechat",
                scope: "channel",
                channelDefault: {},
                resolved: {
                    tools: { fsTools: "deny", shell: "deny" },
                    commands: { mode: "ask" },
                    executionDir: { mode: "shared" },
                },
                chatOverride: null,
                hasOverride: false,
                overrides: [],
                sources: {
                    fsTools: {
                        value: "deny",
                        source: "default",
                        inherited: { value: "deny", source: "default" },
                    },
                    shell: {
                        value: "deny",
                        source: "default",
                        inherited: { value: "deny", source: "default" },
                    },
                    commandMode: {
                        value: "ask",
                        source: "default",
                        inherited: { value: "ask", source: "default" },
                    },
                    executionDir: {
                        value: { mode: "shared" },
                        source: "default",
                        inherited: { value: { mode: "shared" }, source: "default" },
                    },
                    inheritManagedGlobal: {
                        value: false,
                        source: "default",
                        inherited: { value: false, source: "default" },
                    },
                    sandboxNetwork: {
                        value: "inherit",
                        source: "default",
                        inherited: { value: "inherit", source: "default" },
                    },
                    requireSandbox: {
                        value: false,
                        source: "default",
                        inherited: { value: false, source: "default" },
                    },
                },
                rules: { allow: [], deny: [] },
            };
            return result;
        }),
        imPolicySetChannelDefault: vi.fn(async () => ({ channelId: "wechat" })),
        imPolicySetChatOverride: vi.fn(async () => ({ channelId: "wechat" })),
        imPolicyClearChatOverride: vi.fn(async () => ({ channelId: "wechat" })),
        ...overrides,
    } as unknown as TacoClient;
}

describe("useImPolicy", () => {
    it("loads data for the given scope and clears loading", async () => {
        const client = makeClient();
        const { result } = renderHook(
            () => useImPolicy(client, { channelId: "wechat" }),
            queryWrapper(),
        );

        await waitFor(() => {
            assert.ok(result.current.data);
            assert.equal(result.current.data?.channelId, "wechat");
            assert.equal(result.current.loading, false);
        });
    });

    it("saveChannelDefault forwards the patch to imPolicySetChannelDefault", async () => {
        const client = makeClient();
        const { result } = renderHook(() => useImPolicy(client, null), queryWrapper());

        const patch: ImWorkspacePolicyPatch = { tools: { shell: "allow" } };
        let ok = false;
        await act(async () => {
            ok = await result.current.saveChannelDefault("wechat", patch);
        });

        assert.equal(ok, true);
        assert.deepEqual(
            (client.imPolicySetChannelDefault as ReturnType<typeof vi.fn>).mock.calls[0]?.[0],
            { channelId: "wechat", patch },
        );
    });

    it("clearChatOverrideByKey forwards chatKey", async () => {
        const client = makeClient();
        const { result } = renderHook(() => useImPolicy(client, null), queryWrapper());

        let ok = false;
        await act(async () => {
            ok = await result.current.clearChatOverrideByKey("wechat", "a".repeat(64));
        });

        assert.equal(ok, true);
        assert.deepEqual(
            (client.imPolicyClearChatOverride as ReturnType<typeof vi.fn>).mock.calls[0]?.[0],
            { channelId: "wechat", chatKey: "a".repeat(64) },
        );
    });

    it("invalidation is a no-op when the channel doesn't match", async () => {
        const client = makeClient();
        const q = queryWrapper();
        renderHook(
            () => useImPolicy(client, { channelId: "wechat", peerId: "u1", chatId: "c1" }),
            q,
        );
        await waitFor(() =>
            assert.equal((client.imPolicyGet as ReturnType<typeof vi.fn>).mock.calls.length, 1),
        );
        await act(async () => {
            await invalidateImPolicyQueries(q.queryClient, client, "feishu");
        });
        assert.equal((client.imPolicyGet as ReturnType<typeof vi.fn>).mock.calls.length, 1);
    });

    it("invalidation reloads the channel in channel-scope mode", async () => {
        const client = makeClient();
        const q = queryWrapper();
        renderHook(() => useImPolicy(client, { channelId: "wechat" }), q);

        await waitFor(() =>
            assert.equal((client.imPolicyGet as ReturnType<typeof vi.fn>).mock.calls.length, 1),
        );

        await act(async () => {
            await invalidateImPolicyQueries(q.queryClient, client, "wechat");
        });
        await waitFor(() =>
            assert.equal((client.imPolicyGet as ReturnType<typeof vi.fn>).mock.calls.length, 2),
        );
        assert.deepEqual((client.imPolicyGet as ReturnType<typeof vi.fn>).mock.calls[1]?.[0], {
            channelId: "wechat",
            peerId: undefined,
            chatId: undefined,
        });
    });

    it("invalidation is a no-op when disabled", async () => {
        const client = makeClient();
        const q = queryWrapper();
        renderHook(() => useImPolicy(client, { channelId: "wechat" }, false), q);
        await act(async () => {
            await invalidateImPolicyQueries(q.queryClient, client, "wechat");
        });
        assert.equal((client.imPolicyGet as ReturnType<typeof vi.fn>).mock.calls.length, 0);
    });

    it("a failing RPC surfaces in error", async () => {
        const client = makeClient({
            imPolicyGet: vi.fn(async () => {
                throw new Error("boom");
            }),
        });
        const { result } = renderHook(
            () => useImPolicy(client, { channelId: "wechat" }),
            queryWrapper(),
        );

        await waitFor(() => {
            assert.equal(result.current.error, "boom");
        });
    });
});
