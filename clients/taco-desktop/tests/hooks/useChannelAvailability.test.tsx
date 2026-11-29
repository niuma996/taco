import type { ChannelStatusEntry } from "@taco-ai/protocol";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useChannelAvailability } from "../../src/hooks/useChannelAvailability";
import { queryWrapper } from "../helpers/queryWrapper";

vi.mock("../../src/hooks/useSidecarStream", () => ({
    sidecarLogListenerReady: Promise.resolve(),
}));

function channel(overrides: Partial<ChannelStatusEntry> = {}): ChannelStatusEntry {
    return {
        channelId: "wecom",
        name: "wecom",
        state: "connected",
        configured: true,
        ...overrides,
    };
}

function clientWith(configured: ChannelStatusEntry[]) {
    return {
        start: vi.fn(async () => {}),
        channelsList: vi.fn(async () => ({ available: [], configured, failed: [] })),
        onConnectionReady: vi.fn(() => () => {}),
    };
}

describe("useChannelAvailability", () => {
    it("reports a bound and connected channel as usable", async () => {
        const client = clientWith([channel()]);
        const { result } = renderHook(
            () => useChannelAvailability(client as never, "/ws"),
            queryWrapper(),
        );

        await waitFor(() => expect(result.current.settled).toBe(true));
        expect(result.current.canUseChannels).toBe(true);
        expect(result.current.hasConnected).toBe(true);
    });

    it("does not count a declared but never bound channel as usable", async () => {
        // Unbinding clears the credentials but leaves the instance in the
        // global config, so the list stays non-empty.
        const client = clientWith([channel({ configured: false, state: "unbound" })]);
        const { result } = renderHook(
            () => useChannelAvailability(client as never, "/ws"),
            queryWrapper(),
        );

        await waitFor(() => expect(result.current.settled).toBe(true));
        expect(result.current.canUseChannels).toBe(false);
        expect(result.current.hasConnected).toBe(false);
    });

    it("counts a bound channel that lost its connection as usable but not connected", async () => {
        const client = clientWith([channel({ state: "expired" })]);
        const { result } = renderHook(
            () => useChannelAvailability(client as never, "/ws"),
            queryWrapper(),
        );

        await waitFor(() => expect(result.current.settled).toBe(true));
        expect(result.current.canUseChannels).toBe(true);
        expect(result.current.hasConnected).toBe(false);
    });

    it("stays idle until a workspace is known", async () => {
        const client = clientWith([channel()]);
        const { result } = renderHook(
            () => useChannelAvailability(client as never, undefined),
            queryWrapper(),
        );

        await waitFor(() => expect(client.channelsList).not.toHaveBeenCalled());
        expect(result.current.settled).toBe(false);
        expect(result.current.canUseChannels).toBe(false);
    });

    it("stays unsettled when the lookup fails so transient errors do not disable channels", async () => {
        const client = {
            start: vi.fn(async () => {}),
            channelsList: vi.fn(async () => {
                throw new Error("RPC timeout");
            }),
            onConnectionReady: vi.fn(() => () => {}),
        };
        const { result } = renderHook(
            () => useChannelAvailability(client as never, "/ws"),
            queryWrapper(),
        );

        await waitFor(() => expect(client.channelsList).toHaveBeenCalledOnce());
        expect(result.current.settled).toBe(false);
        expect(result.current.canUseChannels).toBe(false);
    });
});
