import { strict as assert } from "node:assert";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AskUserProvider, useAskUser } from "../../src/hooks/useAskUser";
import { useCommandPermissionResolve } from "../../src/hooks/useCommandPermissionResolve";
import type { TacoClient } from "../../src/lib/clients/tacoClient";

describe("useAskUser", () => {
    it("captures the rendered target for both legacy tool-view calls", () => {
        const dispatch = vi.fn();
        const setAnswers = vi.fn();
        let target = { cwd: "/a", sid: "a" };
        const { result, rerender } = renderHook(() => useAskUser(), {
            wrapper: ({ children }: { children: ReactNode }) => (
                <AskUserProvider
                    cwd={target.cwd}
                    sid={target.sid}
                    dispatchAskUser={dispatch}
                    setAskUserAnswers={setAnswers}
                >
                    {children}
                </AskUserProvider>
            ),
        });
        const original = result.current;
        target = { cwd: "/b", sid: "b" };
        rerender();
        act(() => {
            original.setAskUserAnswers("same", { answers: { q: "yes" }, questions: [] });
            original.answerAskUser("same", { q: "yes" });
        });
        assert.deepEqual(dispatch.mock.calls[0], [
            {
                type: "ASKUSER_ANSWERED",
                cwd: "/a",
                sid: "a",
                toolCallId: "same",
                answers: { q: "yes" },
            },
        ]);
        assert.deepEqual(setAnswers.mock.calls[0]?.[2], { workspace: "/a", sessionId: "a" });
    });
});

describe("useCommandPermissionResolve", () => {
    function clientStub() {
        const commandPermissionResolve = vi.fn().mockResolvedValue(undefined);
        return {
            commandPermissionResolve,
            client: { commandPermissionResolve } as unknown as TacoClient,
        };
    }

    describe("useCommandPermissionResolve", () => {
        it("resolves in the workspace it is given", async () => {
            const { client, commandPermissionResolve } = clientStub();
            const { result } = renderHook(() => useCommandPermissionResolve(client, "/active"));
            await result.current.resolveIn("/other", "req-1", true, "session");
            expect(commandPermissionResolve).toHaveBeenCalledWith({
                workspace: "/other",
                requestId: "req-1",
                approved: true,
                scope: "session",
            });
        });

        it("routes the active resolver to the active workspace", async () => {
            const { client, commandPermissionResolve } = clientStub();
            const { result } = renderHook(() => useCommandPermissionResolve(client, "/active"));
            await result.current.resolveActive("req-2", false, "once");
            expect(commandPermissionResolve).toHaveBeenCalledWith({
                workspace: "/active",
                requestId: "req-2",
                approved: false,
                scope: "once",
            });
        });

        it("no-ops when no workspace is open", async () => {
            const { client, commandPermissionResolve } = clientStub();
            const { result } = renderHook(() => useCommandPermissionResolve(client, ""));
            await result.current.resolveActive("req-3", true, "session");
            expect(commandPermissionResolve).not.toHaveBeenCalled();
        });
    });
});
