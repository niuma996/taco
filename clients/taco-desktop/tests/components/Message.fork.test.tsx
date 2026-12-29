import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Message } from "../../src/components/Message";
import type { UiMessage } from "../../src/lib/chat/chatUtils";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
    useUiLanguage: () => "en",
}));

afterEach(cleanup);

describe("Message fork button visibility", () => {
    it("shows fork button on settled user message with entryId and triggers onFork", () => {
        const onFork = vi.fn();
        const m: UiMessage = {
            id: "u1",
            entryId: "entry-u1",
            kind: "user",
            text: "hello",
            ts: 1000,
        };
        render(<Message m={m} isLastInTurn onFork={onFork} />);
        const btn = screen.getByRole("button", { name: "message.forkAction" });
        fireEvent.click(btn);
        expect(onFork).toHaveBeenCalledWith(m);
    });

    it("hides fork button on user message with agentProvenance", () => {
        const m: UiMessage = {
            id: "u-agent",
            entryId: "entry-u-agent",
            kind: "user",
            text: "injected",
            ts: 1000,
            agentProvenance: { relation: "parent", senderSessionId: "p1" },
        };
        render(<Message m={m} isLastInTurn onFork={vi.fn()} />);
        expect(screen.queryByRole("button", { name: "message.forkAction" })).toBeNull();
    });

    it("shows fork button on completed assistant message and disables while forking", () => {
        const onFork = vi.fn();
        const m: UiMessage = {
            id: "a1",
            entryId: "entry-a1",
            kind: "assistant",
            text: "answer",
            ts: 2000,
            tools: [],
            thinking: [],
            stopReason: "stop",
        };
        render(<Message m={m} isLastInTurn onFork={onFork} forking />);
        const btn = screen.getByRole("button", { name: "message.forkAction" }) as HTMLButtonElement;
        expect(btn.disabled).toBe(true);
    });

    for (const stopReason of ["error", "aborted", "deferred"]) {
        it(`hides fork button on assistant message with stopReason=${stopReason}`, () => {
            const m: UiMessage = {
                id: `a-${stopReason}`,
                entryId: `entry-${stopReason}`,
                kind: "assistant",
                text: "partial",
                ts: 2000,
                tools: [],
                thinking: [],
                stopReason,
            };
            render(<Message m={m} isLastInTurn onFork={vi.fn()} />);
            expect(screen.queryByRole("button", { name: "message.forkAction" })).toBeNull();
        });
    }

    it("hides fork button when entryId is missing", () => {
        const m: UiMessage = {
            id: "a-no-entry",
            kind: "assistant",
            text: "answer",
            ts: 2000,
            tools: [],
            thinking: [],
            stopReason: "stop",
        };
        render(<Message m={m} isLastInTurn onFork={vi.fn()} />);
        expect(screen.queryByRole("button", { name: "message.forkAction" })).toBeNull();
    });

    it("shows fork button for live-answered askUser and reloaded planExit with waiting=true", () => {
        const answeredAskUser: UiMessage = {
            id: "a-answered",
            entryId: "entry-a-answered",
            kind: "assistant",
            text: "",
            ts: 2000,
            tools: [
                {
                    id: "tc-ask",
                    name: "askUser",
                    args: {},
                    status: "ok",
                    details: { waiting: true, answers: { q: "yes" } },
                },
            ],
            thinking: [],
            stopReason: "toolUse",
        };
        const { rerender } = render(<Message m={answeredAskUser} isLastInTurn onFork={vi.fn()} />);
        expect(screen.getByRole("button", { name: "message.forkAction" })).toBeTruthy();

        const reloadedPlanExit: UiMessage = {
            ...answeredAskUser,
            id: "a-plan-exit",
            tools: [
                {
                    id: "tc-plan",
                    name: "planExit",
                    args: {},
                    status: "ok",
                    details: { waiting: true },
                },
            ],
        };
        rerender(<Message m={reloadedPlanExit} isLastInTurn onFork={vi.fn()} />);
        expect(screen.getByRole("button", { name: "message.forkAction" })).toBeTruthy();
    });

    it("hides fork button when turn is in progress or onFork is omitted for pending input", () => {
        const pending: UiMessage = {
            id: "a-pending",
            entryId: "entry-a-pending",
            kind: "assistant",
            text: "",
            ts: 2000,
            tools: [
                {
                    id: "tc-ask",
                    name: "askUser",
                    args: {},
                    status: "ok",
                    details: { waiting: true },
                },
            ],
            thinking: [],
            stopReason: "toolUse",
        };
        const { rerender } = render(
            <Message m={pending} isLastInTurn isTurnInProgress onFork={vi.fn()} />,
        );
        expect(screen.queryByRole("button", { name: "message.forkAction" })).toBeNull();

        rerender(<Message m={pending} isLastInTurn onFork={undefined} />);
        expect(screen.queryByRole("button", { name: "message.forkAction" })).toBeNull();
    });
});
