import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Message } from "../../src/components/Message";
import type { UiMessage } from "../../src/lib/chat/chatUtils";

vi.mock("@tauri-apps/api/core", async (original) => ({
    ...(await original<typeof import("@tauri-apps/api/core")>()),
    convertFileSrc: (path: string) => `asset://localhost${path}`,
}));
vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
    useUiLanguage: () => "en",
}));
afterEach(cleanup);
const base = { kind: "user", id: "u", ts: 1, text: "" } as const;

it("renders segments in order, with a chip inside the quote and no duplicate body or attachments", () => {
    const file = {
        name: "sent.txt",
        path: "/files/sent.txt",
        mimeType: "text/plain",
        kind: "file",
        size: 12,
    } as const;
    const m: UiMessage = {
        ...base,
        text: "before\nafter",
        attachments: [file],
        userSegments: [
            { type: "text", text: "before" },
            { type: "quote", kind: "text", text: "someone else's words" },
            { type: "quote", kind: "file", attachment: { ...file, name: "reference.txt" } },
            { type: "text", text: "after" },
        ],
    };
    const { container } = render(<Message m={m} />);
    const bubble = container.querySelector(".message.user");
    expect(bubble?.textContent).toMatch(/before.*someone else's words.*reference\.txt.*after/s);
    expect(screen.queryByText("before after")).toBeNull();
    expect(screen.getByText("sent.txt").closest("blockquote")).toBeNull();
    expect(screen.getByText("reference.txt").closest("blockquote .attachment-chip")).not.toBeNull();
});

it.each(["image", "file", "voice", "video"] as const)(
    "shows unavailable quoted %s without an open action",
    (kind) => {
        render(
            <Message m={{ ...base, userSegments: [{ type: "quote", kind, name: "missing" }] }} />,
        );
        const quote = within(screen.getByRole("blockquote"));
        expect(quote.getByText("missing")).toBeTruthy();
        expect(quote.getByText(`message.quote.${kind}`)).toBeTruthy();
        expect(quote.getByText("message.quote.unavailable")).toBeTruthy();
        expect(quote.queryByRole("button")).toBeNull();
        expect(quote.queryByRole("link")).toBeNull();
    },
);

it("shows one thumbnail for a quoted image in an otherwise empty bubble", () => {
    const attachment = {
        kind: "image",
        name: "photo.png",
        mimeType: "image/png",
        size: 32,
        path: "/files/photo.png",
    } as const;
    render(
        <Message
            m={{
                ...base,
                userSegments: [{ type: "quote", kind: "image", name: attachment.name, attachment }],
            }}
        />,
    );
    const quote = screen.getByRole("blockquote");
    expect(within(quote).getByText(attachment.name)).toBeTruthy();
    expect(quote.querySelector("img")?.getAttribute("src")).toBe(
        "asset://localhost/files/photo.png",
    );
    expect(screen.queryByText("message.quote.unavailable")).toBeNull();
});

it("does not show unavailable for a quoted voice message that has transcription text", () => {
    render(
        <Message
            m={{
                ...base,
                userSegments: [{ type: "quote", kind: "voice", text: "hello from voice" }],
            }}
        />,
    );
    const quote = within(screen.getByRole("blockquote"));
    expect(quote.getByText("message.quote.voice")).toBeTruthy();
    expect(quote.getByText("hello from voice")).toBeTruthy();
    expect(quote.queryByText("message.quote.unavailable")).toBeNull();
});

it("renders role label and jump action for in-session quotes and triggers onQuote from meta", () => {
    const onJump = vi.fn();
    const onQuote = vi.fn();
    render(
        <Message
            isLastInTurn
            onJumpToMessage={onJump}
            onQuote={onQuote}
            m={{
                ...base,
                text: "follow-up question",
                userSegments: [
                    {
                        type: "quote",
                        kind: "text",
                        role: "assistant",
                        messageId: "asst-1",
                        text: "prior assistant answer",
                    },
                    { type: "text", text: "follow-up question" },
                ],
            }}
        />,
    );
    const jumpButton = screen.getByRole("button", { name: "message.quote.assistant" });
    fireEvent.click(jumpButton);
    expect(onJump).toHaveBeenCalledWith("asst-1");

    const quoteButton = screen.getByRole("button", { name: "message.quoteAction" });
    fireEvent.click(quoteButton);
    expect(onQuote).toHaveBeenCalledWith({
        role: "user",
        messageId: "u",
        text: "follow-up question",
    });
});

it("localizes a model connection warning and preserves its diagnostic in the tooltip", () => {
    const text = "⚠ Connection error.: other side closed (UND_ERR_SOCKET)";
    render(
        <Message m={{ id: "err", ts: 1, kind: "system", text, failureKind: "modelConnection" }} />,
    );
    expect(screen.getByText("⚠ message.modelConnectionInterrupted").getAttribute("title")).toBe(
        text,
    );
});
