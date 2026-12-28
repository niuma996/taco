import { strict as assert } from "node:assert";
import { act, renderHook } from "@testing-library/react";
import { describe, it } from "vitest";
import { useLlmDump } from "../../src/hooks/useLlmDump";

const HEADER = "[taco:llm] === payload to model ===";
const BODY = "[taco:llm] hello";

describe("useLlmDump", () => {
    it("keeps buffered entries on null -> sessionKey so a new session's first LLM call stays visible", () => {
        const { result, rerender } = renderHook(({ key }) => useLlmDump(key), {
            initialProps: { key: null as string | null },
        });
        act(() => {
            result.current.push(HEADER);
            result.current.push(BODY);
        });
        assert.equal(result.current.entries.length, 1);
        assert.equal(result.current.epoch, 0);

        rerender({ key: "/ws s1" });
        assert.equal(result.current.entries.length, 1);
        assert.equal(result.current.epoch, 0);
    });

    it("clears entries and bumps epoch when switching away from an active session", () => {
        const { result, rerender } = renderHook(({ key }) => useLlmDump(key), {
            initialProps: { key: "/ws s1" as string | null },
        });
        act(() => {
            result.current.push(HEADER);
            result.current.push(BODY);
        });
        assert.equal(result.current.entries.length, 1);

        rerender({ key: "/ws s2" });
        assert.equal(result.current.entries.length, 0);
        assert.equal(result.current.epoch, 1);

        act(() => {
            result.current.push(HEADER);
        });
        assert.equal(result.current.entries.length, 1);

        rerender({ key: null });
        assert.equal(result.current.entries.length, 0);
        assert.equal(result.current.epoch, 2);
    });
});
