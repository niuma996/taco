import { strict as assert } from "node:assert";
import { asWorkspaceId } from "@taco-ai/protocol";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSaveConfigPatch } from "../../src/hooks/primitives/useSaveConfigPatch.ts";
import { useManagementQuerySync } from "../../src/hooks/useManagementQuerySync";
import { useProviders } from "../../src/hooks/useProviders";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { invalidateCatalogQueries } from "../../src/lib/queries/queryClient";
import { queryWrapper } from "../helpers/queryWrapper";

describe("useManagementQuerySync", () => {
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });
    const A = asWorkspaceId("/a");
    const B = asWorkspaceId("/b");
    const result = (id: string) => ({
        providers: [{ id, name: id, configured: true, custom: false, models: [] }],
    });
    function deferred<T>() {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((yes) => {
            resolve = yes;
        });
        return { promise, resolve };
    }

    describe("management query lifecycle", () => {
        it("marks hidden catalogs stale and refreshes them when enabled again", async () => {
            const providersList = vi.fn(async ({ workspace }: { workspace: string }) =>
                result(workspace),
            );
            const client = { providersList } as unknown as TacoClient;
            const options = queryWrapper();
            const view = renderHook(
                ({ workspace, active }) => useProviders(client, workspace, active),
                { ...options, initialProps: { workspace: A, active: true } },
            );
            await waitFor(() => expect(view.result.current.providers[0]?.id).toBe(A));
            view.rerender({ workspace: B, active: true });
            await waitFor(() => expect(view.result.current.providers[0]?.id).toBe(B));
            providersList.mockResolvedValue(result("updated A"));
            await act(async () => invalidateCatalogQueries(options.queryClient, client, A));
            expect(providersList).toHaveBeenCalledTimes(2);
            view.rerender({ workspace: A, active: true });
            await waitFor(() => expect(view.result.current.providers[0]?.id).toBe("updated A"));
        });

        it("reconnect cancels an older generation before refetch and rejects its late result", async () => {
            let ready!: () => void;
            const old = deferred<ReturnType<typeof result>>();
            const off = vi.fn();
            const providersList = vi
                .fn()
                .mockReturnValueOnce(old.promise)
                .mockResolvedValue(result("new generation"));
            const client = {
                providersList,
                onConnectionReady: (callback: () => void) => {
                    ready = callback;
                    return off;
                },
            } as unknown as TacoClient;
            const options = queryWrapper();
            const sync = renderHook(() => useManagementQuerySync(client), options);
            const view = renderHook(() => useProviders(client, A), options);
            await waitFor(() => expect(providersList).toHaveBeenCalledTimes(1));
            act(() => ready());
            await waitFor(() =>
                expect(view.result.current.providers[0]?.id).toBe("new generation"),
            );
            await act(async () => old.resolve(result("obsolete")));
            expect(view.result.current.providers[0]?.id).toBe("new generation");
            sync.unmount();
            expect(off).toHaveBeenCalledTimes(1);
        });
    });
});

describe("useSaveConfigPatch", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    function makeFakeClient(writeImpl: () => Promise<unknown>): {
        settingsWrite: typeof writeImpl;
        settingsGet: () => Promise<{ global: Record<string, unknown> }>;
    } {
        return {
            settingsWrite: writeImpl,
            settingsGet: async () => ({ global: {} }),
        };
    }

    describe("useSaveConfigPatch", () => {
        it("rethrows settingsWrite failures so callers can gate UI on success", async () => {
            const client = makeFakeClient(async () => {
                throw new Error("disk write failed");
            });
            const { result } = renderHook(() => useSaveConfigPatch(client as never));

            let thrown: Error | undefined;
            await act(async () => {
                try {
                    // Patch payload is irrelevant — the test only cares about the
                    // rejection propagation; cast through never keeps the test
                    // focused on the hook's save semantics.
                    await result.current.save({
                        kind: "global",
                        patch: { foo: "bar" },
                    } as never);
                } catch (e) {
                    thrown = e as Error;
                }
            });

            assert.ok(thrown, "save() must reject when settingsWrite throws");
            assert.match(thrown?.message ?? "", /disk write failed/);
            assert.equal(result.current.error, "disk write failed");
            assert.equal(result.current.saving, false);
        });

        it("resolves when settingsWrite succeeds", async () => {
            const client = makeFakeClient(async () => ({ global: { foo: "bar" } }));
            const { result } = renderHook(() => useSaveConfigPatch(client as never));

            await act(async () => {
                await result.current.save({ kind: "global", patch: { foo: "bar" } } as never);
            });

            assert.equal(result.current.error, null);
            assert.equal(result.current.saving, false);
        });

        it("does not call settingsWrite a second time while a save is in flight", async () => {
            let inflight = false;
            let concurrentCalls = 0;
            const client = makeFakeClient(async () => {
                if (inflight) concurrentCalls += 1;
                inflight = true;
                await new Promise((r) => setTimeout(r, 20));
                inflight = false;
                return { global: {} };
            });
            const { result } = renderHook(() => useSaveConfigPatch(client as never));

            await act(async () => {
                const p1 = result.current.save({ kind: "global", patch: { a: 1 } } as never);
                const p2 = result.current.save({ kind: "global", patch: { a: 2 } } as never);
                await Promise.all([p1, p2]);
            });

            assert.equal(concurrentCalls, 0, "concurrent saves must not overlap");
        });
    });
});
