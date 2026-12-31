/**
 * ToolCardShell region resolution — the shell owns every region and resolves
 * each against the tool's registry entry.
 *
 * Covers: unregistered tools get both defaults; a spec's body replaces the
 * default body; a null summary suppresses the head digest; the raw-args toggle
 * is present on every card whatever its regions chose; and the shell view now
 * actually renders (it was registered under a tool name that never existed).
 */
import { strict as assert } from "node:assert";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, vi } from "vitest";

import { ToolCardShell } from "../../../src/components/ToolCardShell";
import "../../../src/components/toolViews/index.ts";
import { SubagentProvider } from "../../../src/hooks/useSubagent";
import type { UiToolCall } from "../../../src/lib/chat/chatUtils";

// Echoes the source inside a .shiki pre, matching shiki's real wrapper shape
// without pulling grammars into the test. The `lang` is captured so the JSON /
// plain-text branch can be asserted.
const highlightCalls: { code: string; lang: string }[] = [];
vi.mock("../../../src/lib/shikiHighlighter", () => ({
    highlightCodeToHtml: vi.fn(async (code: string, lang: string) => {
        highlightCalls.push({ code, lang });
        return `<pre class="shiki"><code>${code}</code></pre>`;
    }),
}));

function call(overrides: Partial<UiToolCall> = {}): UiToolCall {
    return { id: "c1", name: "unregisteredTool", args: {}, status: "ok", ...overrides };
}

describe("ToolCardShell regions", () => {
    afterEach(cleanup);

    it("uses both defaults for an unregistered tool", () => {
        render(<ToolCardShell tool={call({ args: { path: "src/a.ts" }, resultText: "done" })} />);

        assert.ok(screen.getByText("unregisteredTool"));
        // Default summary guesses `path`; default body prints the result text.
        assert.ok(screen.getByText("src/a.ts"));
        assert.ok(screen.getByText("done"));
    });

    it("renders the shell view's command block and suppresses the head digest", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({ name: "shell", args: { command: "ls -la" }, resultText: "a\nb" })}
            />,
        );

        // Body override renders the terminal-style command line…
        assert.ok(container.querySelector(".tool-card-shell-cmd"));
        assert.ok(screen.getByText("ls -la"));
        // …and the head no longer repeats the command as a summary.
        assert.equal(container.querySelector(".tool-card-summary"), null);
    });

    it("shows the pattern in the head for grep (summary-only spec)", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({
                    name: "grep",
                    args: { pattern: "createReadTool", path: "src" },
                    resultText: "src/a.ts:1:createReadTool",
                })}
            />,
        );

        assert.equal(
            container.querySelector(".tool-card-summary")?.textContent,
            "createReadTool · src",
        );
        // No body override: the default body still prints the match list.
        assert.ok(screen.getByText("src/a.ts:1:createReadTool"));
    });

    it("keeps the status icon and name fixed even for overriding tools", () => {
        const { container } = render(
            <ToolCardShell
                tool={call({ name: "shell", args: { command: "x" }, status: "error" })}
            />,
        );

        // The card's state class carries the status colour; the icon itself
        // only needs the shared icon class.
        assert.ok(container.querySelector(".tool-card.error"));
        assert.ok(container.querySelector(".tool-card-icon"));
        assert.ok(screen.getByText("shell"));
    });

    it("renders chatToAgent as a jumpable child-session card", async () => {
        const openInPanel = vi.fn();
        render(
            <SubagentProvider
                cwd="/proj"
                loadSubagentHistory={async () => {}}
                liveMessagesFor={() => []}
                historyMessagesFor={() => []}
                openInPanel={openInPanel}
            >
                <ToolCardShell
                    tool={call({
                        name: "chatToAgent",
                        args: { subSessionId: "sub-1", prompt: "继续检查" },
                        details: {
                            subSessionId: "sub-1",
                            messageId: "msg-1",
                            runId: "run-1",
                            status: "queued",
                            effectiveDelivery: "queued",
                        },
                    })}
                />
            </SubagentProvider>,
        );

        assert.ok(screen.getByText("继续检查"));
        await userEvent
            .setup({ delay: null })
            .click(document.querySelector(".agent-card-header") as HTMLButtonElement);
        assert.deepEqual(openInPanel.mock.calls, [["sub-1"]]);
    });

    it("shows the subagent runtime badge and an open affordance on agent cards", async () => {
        const openInPanel = vi.fn();
        const { container } = render(
            <SubagentProvider
                cwd="/proj"
                agentRuntimeFor={(agentType) => (agentType === "reviewer" ? "codex" : undefined)}
                loadSubagentHistory={async () => {}}
                liveMessagesFor={() => []}
                historyMessagesFor={() => []}
                openInPanel={openInPanel}
            >
                <ToolCardShell
                    tool={call({
                        name: "agent",
                        args: { subagent_type: "reviewer", description: "Inspect implementation" },
                        details: {
                            status: "error",
                            agentType: "reviewer",
                            subSessionId: "sub-1",
                        },
                        status: "error",
                    })}
                />
            </SubagentProvider>,
        );

        assert.equal(
            container.querySelector(".agent-card-runtime")?.textContent,
            "agents.runtimeCodex",
        );
        assert.ok(container.querySelector(".agent-card-type.ui-badge"));
        assert.ok(container.querySelector(".agent-card-open"));
        await userEvent
            .setup({ delay: null })
            .click(container.querySelector(".agent-card-header") as HTMLButtonElement);
        assert.deepEqual(openInPanel.mock.calls, [["sub-1"]]);
    });

    it("appends caller children below the body", () => {
        const { container } = render(
            <ToolCardShell tool={call({ resultText: "body text" })}>
                <div className="extra-slot">permission</div>
            </ToolCardShell>,
        );

        const card = container.querySelector(".tool-card");
        const children = Array.from(card?.children ?? []);
        const bodyIndex = children.findIndex((c) => c.classList.contains("tool-card-result"));
        const extraIndex = children.findIndex((c) => c.classList.contains("extra-slot"));
        assert.ok(bodyIndex >= 0 && extraIndex > bodyIndex, "children must follow the body");
    });
});

describe("ToolCardShell raw args", () => {
    afterEach(cleanup);

    it("stays collapsed until the toggle is clicked", async () => {
        const { container } = render(
            <ToolCardShell tool={call({ args: { path: "src/a.ts", limit: 20 } })} />,
        );

        assert.equal(container.querySelector(".tool-card-raw"), null);

        const toggle = container.querySelector(".tool-card-raw-toggle");
        assert.ok(toggle, "every card with args gets a toggle");
        assert.equal(toggle?.getAttribute("aria-expanded"), "false");

        await userEvent.setup({ delay: null }).click(toggle as Element);

        assert.equal(toggle?.getAttribute("aria-expanded"), "true");
        // Pretty-printed, so both keys survive the round trip.
        const raw = container.querySelector(".tool-card-raw")?.textContent ?? "";
        assert.ok(raw.includes('"path": "src/a.ts"'), raw);
        assert.ok(raw.includes('"limit": 20'), raw);
    });

    it("collapses again on a second click", async () => {
        const { container } = render(<ToolCardShell tool={call({ args: { a: 1 } })} />);
        const toggle = container.querySelector(".tool-card-raw-toggle") as Element;
        const user = userEvent.setup({ delay: null });

        await user.click(toggle);
        assert.ok(container.querySelector(".tool-card-raw"));
        await user.click(toggle);
        assert.equal(container.querySelector(".tool-card-raw"), null);
    });

    it("is reachable on cards whose summary is suppressed", async () => {
        // shell's spec returns a null summary, so the toggle is the only way to
        // see the arguments the model actually sent.
        const { container } = render(
            <ToolCardShell
                tool={call({ name: "shell", args: { command: "ls -la", timeout: 5000 } })}
            />,
        );

        assert.equal(container.querySelector(".tool-card-summary"), null);
        await userEvent
            .setup({ delay: null })
            .click(container.querySelector(".tool-card-raw-toggle") as Element);
        assert.ok(
            container.querySelector(".tool-card-raw")?.textContent?.includes('"timeout": 5000'),
        );
    });

    it("renders the raw block above the body", async () => {
        const { container } = render(
            <ToolCardShell tool={call({ args: { a: 1 }, resultText: "output" })} />,
        );
        await userEvent
            .setup({ delay: null })
            .click(container.querySelector(".tool-card-raw-toggle") as Element);

        const children = Array.from(container.querySelector(".tool-card")?.children ?? []);
        const rawIndex = children.findIndex((c) => c.classList.contains("tool-card-raw"));
        const bodyIndex = children.findIndex((c) => c.classList.contains("tool-card-result"));
        assert.ok(
            rawIndex >= 0 && bodyIndex > rawIndex,
            "raw args belong with the head, above output",
        );
    });

    it("omits the toggle when there are no args", () => {
        const { container } = render(<ToolCardShell tool={call({ args: undefined })} />);
        assert.equal(container.querySelector(".tool-card-raw-toggle"), null);
    });

    it("highlights object args as JSON", async () => {
        highlightCalls.length = 0;
        const { container } = render(<ToolCardShell tool={call({ args: { path: "a.ts" } })} />);
        await userEvent
            .setup({ delay: null })
            .click(container.querySelector(".tool-card-raw-toggle") as Element);

        await waitFor(() => {
            assert.ok(container.querySelector(".tool-card-raw .shiki"), "expected shiki output");
        });
        assert.deepEqual(
            highlightCalls.map((c) => c.lang),
            ["json"],
        );
    });

    it("does not highlight non-object args as JSON", async () => {
        highlightCalls.length = 0;
        // A string arg is shown verbatim and is not valid JSON.
        const { container } = render(<ToolCardShell tool={call({ args: "raw string" })} />);
        await userEvent
            .setup({ delay: null })
            .click(container.querySelector(".tool-card-raw-toggle") as Element);

        assert.equal(container.querySelector(".tool-card-raw")?.textContent, "raw string");
        assert.deepEqual(highlightCalls, [], "text lang must skip the highlighter");
    });
});
