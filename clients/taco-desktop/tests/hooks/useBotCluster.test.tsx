import {
    type BotGroupMessage,
    type BotGroupProfile,
    type BotProfile,
    PushMethods,
    type ServerPush,
} from "@taco-ai/protocol";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBotCluster } from "../../src/hooks/useBotCluster";
import type { TacoClient } from "../../src/lib/clients/tacoClient";

vi.mock("../../src/hooks/useSidecarStream", () => ({
    sidecarLogListenerReady: Promise.resolve(),
}));

afterEach(cleanup);

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeBot(id: string): BotProfile {
    return {
        id,
        name: `Bot ${id}`,
        handle: id,
        description: "",
        inheritGlobalInstructions: true,
        inheritGlobalMemory: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
        toolsPolicy: {
            fsTools: "allow",
            shell: "allow",
            subagents: "allow",
            unattendedPolicy: "read-only",
        },
    };
}

function makeGroup(id: string): BotGroupProfile {
    return {
        id,
        name: `Group ${id}`,
        description: "",
        memberBotIds: ["b1"],
        relayLimit: 6,
        createdAt: 1,
        updatedAt: 1,
    };
}

function makeMsg(groupId: string, msgId: string, createdAt: number): BotGroupMessage {
    return {
        msgId,
        groupId,
        sender: { kind: "user", id: "user", name: "User" },
        content: `msg-${msgId}`,
        mentions: { all: false, botIds: [] },
        relayDepth: 0,
        createdAt,
    };
}

function createMockClient() {
    const pushListeners: Array<(push: ServerPush) => void> = [];
    const client = {
        start: vi.fn(async () => {}),
        botsList: vi.fn(async () => ({ bots: [makeBot("b1")] })),
        botGroupsList: vi.fn(async () => ({ groups: [makeGroup("g1")] })),
        botTemplatesList: vi.fn(async () => ({ templates: [] })),
        botGroupsHistory: vi.fn(async ({ groupId }: { groupId: string }) => ({
            messages: [makeMsg(groupId, "m1", 10)],
            hasMore: false,
        })),
        onPush: vi.fn((cb: (push: ServerPush) => void) => {
            pushListeners.push(cb);
            return () => {
                const idx = pushListeners.indexOf(cb);
                if (idx >= 0) pushListeners.splice(idx, 1);
            };
        }),
    };
    const emitPush = (push: ServerPush) => {
        for (const cb of [...pushListeners]) cb(push);
    };
    return { client, emitPush };
}

describe("useBotCluster", () => {
    it("keeps bots, groups, and history across transportCwd switches (server-global state)", async () => {
        const { client } = createMockClient();
        const { result, rerender } = renderHook(
            ({ cwd }: { cwd: string | undefined }) =>
                useBotCluster(client as unknown as TacoClient, cwd),
            { initialProps: { cwd: "/ws-a" as string | undefined } },
        );

        await waitFor(() => expect(result.current.groups).toHaveLength(1));

        act(() => {
            result.current.setActiveGroupId("g1");
        });
        await waitFor(() => expect(result.current.messagesByGroup.g1).toHaveLength(1));
        expect(client.botGroupsHistory).toHaveBeenCalledTimes(1);

        // Switching the local repository must not flash or wipe the bot
        // cluster: it is a server-global resource tied to the connection.
        rerender({ cwd: "/ws-b" });
        expect(result.current.activeGroupId).toBe("g1");
        expect(result.current.messagesByGroup.g1).toHaveLength(1);
        expect(result.current.groups).toHaveLength(1);

        // No history refetch for the already-loaded group either.
        await act(() => new Promise((r) => setTimeout(r, 20)));
        expect(client.botGroupsHistory).toHaveBeenCalledTimes(1);
    });

    it("discards stale refresh responses when a newer refresh wins", async () => {
        const { client } = createMockClient();
        const slowFirst = deferred<{ bots: BotProfile[] }>();
        let call = 0;
        client.botsList.mockImplementation(() => {
            call++;
            if (call === 1) return slowFirst.promise;
            return Promise.resolve({ bots: [makeBot("b-new")] });
        });

        const { result } = renderHook(() =>
            useBotCluster(client as unknown as TacoClient, "/ws-a"),
        );

        await waitFor(() => expect(client.botsList).toHaveBeenCalledTimes(1));
        // A second refresh supersedes the slow first one.
        await act(async () => {
            await result.current.refresh();
        });
        await waitFor(() => expect(result.current.bots.map((b) => b.id)).toEqual(["b-new"]));

        // The late first response must not overwrite the newer result.
        await act(async () => {
            slowFirst.resolve({ bots: [makeBot("b-stale")] });
            await Promise.resolve();
        });
        expect(result.current.bots.map((b) => b.id)).toEqual(["b-new"]);
    });

    it("ignores malformed push payloads and deduplicates live messages", async () => {
        const { client, emitPush } = createMockClient();
        const { result } = renderHook(() =>
            useBotCluster(client as unknown as TacoClient, "/ws-a"),
        );

        await waitFor(() => expect(result.current.groups).toHaveLength(1));

        act(() => {
            // Malformed payloads must not throw or corrupt state.
            emitPush({
                method: PushMethods.BotGroupMessage,
                params: null,
            } as unknown as ServerPush);
            emitPush({
                method: PushMethods.BotGroupMemberStatus,
                params: { groupId: 123 },
            } as unknown as ServerPush);

            const msg = makeMsg("g1", "m-live", 20);
            emitPush({
                method: PushMethods.BotGroupMessage,
                params: { message: msg },
            } as unknown as ServerPush);
            emitPush({
                method: PushMethods.BotGroupMessage,
                params: { message: msg },
            } as unknown as ServerPush);
        });

        expect(result.current.messagesByGroup.g1).toHaveLength(1);
        expect(result.current.messagesByGroup.g1?.[0]?.msgId).toBe("m-live");
    });
});
