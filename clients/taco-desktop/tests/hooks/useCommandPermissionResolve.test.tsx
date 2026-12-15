/**
 * useCommandPermissionResolve — the two permission routes the shell exposes:
 * an explicit workspace (work queue) and the active one (chat).
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useCommandPermissionResolve } from "../../src/hooks/useCommandPermissionResolve";
import type { TacoClient } from "../../src/lib/clients/tacoClient";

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
