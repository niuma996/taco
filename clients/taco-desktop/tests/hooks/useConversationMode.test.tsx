import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
    type UseConversationModeOptions,
    useConversationMode,
} from "../../src/hooks/useConversationMode";

const DEFAULTS: UseConversationModeOptions = {
    activeCwd: "",
    startupMode: undefined,
    startupReady: false,
    channelsSettled: false,
    canUseChannels: false,
};

function renderMode(overrides: Partial<UseConversationModeOptions> = {}) {
    const initialProps: UseConversationModeOptions = { ...DEFAULTS, ...overrides };
    return renderHook((props: UseConversationModeOptions) => useConversationMode(props), {
        initialProps,
    });
}

describe("useConversationMode", () => {
    it("opens the workspace list when no preference was stored", () => {
        const { result } = renderMode({ startupReady: true, channelsSettled: true });

        expect(result.current.mode).toBe("workspace");
    });

    it("opens the channel list when the stored preference asks for it", () => {
        const { result } = renderMode({
            startupMode: "im",
            startupReady: true,
            channelsSettled: true,
            canUseChannels: true,
        });

        expect(result.current.mode).toBe("im");
    });

    it("falls back to the workspace list when the preferred channel is gone", () => {
        const { result } = renderMode({
            startupMode: "im",
            startupReady: true,
            channelsSettled: true,
            canUseChannels: false,
        });

        expect(result.current.mode).toBe("workspace");
    });

    it("applies the preference at once and falls back once the channel list answers", () => {
        const { result, rerender } = renderMode({
            startupMode: "im",
            startupReady: true,
            channelsSettled: false,
            canUseChannels: false,
        });
        // The sidecar has not answered yet, so the preference applies straight
        // away rather than waiting for the channel list.
        expect(result.current.mode).toBe("im");

        rerender({
            ...DEFAULTS,
            startupMode: "im",
            startupReady: true,
            channelsSettled: true,
            canUseChannels: false,
        });
        expect(result.current.mode).toBe("workspace");
    });

    it("keeps the channel preference when the active workspace resolves", () => {
        const { result, rerender } = renderMode({
            startupMode: "im",
            startupReady: true,
            channelsSettled: true,
            canUseChannels: true,
        });
        expect(result.current.mode).toBe("im");

        // The cold start resolves the active cwd from "" to a real path;
        // that is not a navigation and must not undo the preference.
        rerender({
            ...DEFAULTS,
            startupMode: "im",
            startupReady: true,
            channelsSettled: true,
            canUseChannels: true,
            activeCwd: "/repo",
        });
        expect(result.current.mode).toBe("im");

        // A later move to another workspace is a navigation.
        rerender({
            ...DEFAULTS,
            startupMode: "im",
            startupReady: true,
            channelsSettled: true,
            canUseChannels: true,
            activeCwd: "/other",
        });
        expect(result.current.mode).toBe("workspace");
    });

    it("follows the active conversation once the start is over", () => {
        const { result, rerender } = renderMode({
            startupReady: true,
            channelsSettled: true,
        });
        rerender({ ...DEFAULTS, startupReady: true, channelsSettled: true, activeCwd: "/repo" });
        rerender({
            ...DEFAULTS,
            startupReady: true,
            channelsSettled: true,
            activeCwd: "im://wecom/peer/chat",
        });

        expect(result.current.mode).toBe("im");
    });

    it("lets a manual choice outrank a preference that arrives late", () => {
        const { result, rerender } = renderMode();

        act(() => result.current.selectMode("im"));
        expect(result.current.mode).toBe("im");

        rerender({
            ...DEFAULTS,
            startupMode: "workspace",
            startupReady: true,
            channelsSettled: true,
        });

        expect(result.current.mode).toBe("im");
    });
});
