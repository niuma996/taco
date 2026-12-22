/**
 * SubagentPanel integration test (vitest + @testing-library/react).
 *
 * Covers: rendering provided subagent entries, selection, detached row disabled,
 * empty / no-match states, history lazy load with retry.
 *
 * Run:
 *   pnpm --filter @taco-ai/desktop test:subagent-panel
 */
import { strict as assert } from "node:assert";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, it, test, vi } from "vitest";

import { SubagentPanel } from "../../src/components/panels/SubagentPanel";
import { SubagentProvider } from "../../src/hooks/useSubagent";
import * as useI18n from "../../src/i18n/useI18n";
import type { UiMessage, UiToolCall } from "../../src/lib/chat/chatUtils";
import { deriveSubagents } from "../../src/lib/chat/subagentList";

// useT returns the key itself so assertions read against i18n keys.
vi.spyOn(useI18n, "useT").mockReturnValue({
    t: (key: string) => key,
} as unknown as ReturnType<typeof useI18n.useT>);

function asst(id: string, tools: UiToolCall[]): UiMessage {
    return { id, kind: "assistant", text: "", ts: 0, tools, thinking: [] };
}

function agentTool(over: Partial<UiToolCall> = {}): UiToolCall {
    return {
        id: "call-1",
        name: "agent",
        args: { subagent_type: "Explore", description: "查找配置", prompt: "去找配置" },
        status: "ok",
        details: { subSessionId: "sub-1", agentType: "Explore" },
        ...over,
    };
}

const userMsg: UiMessage = { id: "cm1", kind: "user", text: "子会话消息", ts: 0 };

function longConversation(turns: number): UiMessage[] {
    const messages: UiMessage[] = [];
    for (let i = 0; i < turns; i++) {
        messages.push(
            { id: `u-${i}`, kind: "user", text: `question ${i}`, ts: i * 2 },
            {
                id: `a-${i}`,
                kind: "assistant",
                text: `answer ${i}`,
                ts: i * 2 + 1,
                tools: [],
                thinking: [],
            },
        );
    }
    return messages;
}

afterEach(cleanup);

interface HarnessOpts {
    messages?: UiMessage[];
    selected?: string | null;
    live?: Record<string, UiMessage[]>;
    history?: Record<string, UiMessage[]>;
    loadHistory?: (subSessionId: string) => Promise<void>;
    holdSubagentSession?: (subSessionId: string) => () => void;
    onSelect?: (id: string) => void;
    onClose?: () => void;
}

function renderPanel(opts: HarnessOpts = {}) {
    const {
        messages = [asst("m1", [agentTool()])],
        selected = null,
        live = {},
        history = {},
        loadHistory = async () => {},
        holdSubagentSession,
        onSelect = () => {},
        onClose = () => {},
    } = opts;

    return render(
        <SubagentProvider
            cwd="/proj"
            loadSubagentHistory={loadHistory}
            liveMessagesFor={(id) => live[id] ?? []}
            historyMessagesFor={(id) => history[id] ?? []}
            openInPanel={() => {}}
            holdSubagentSession={holdSubagentSession}
        >
            <SubagentPanel
                entries={deriveSubagents(messages)}
                open={true}
                selectedSubSessionId={selected}
                onSelect={onSelect}
                onClose={onClose}
            />
        </SubagentProvider>,
    );
}

describe("SubagentPanel — 列表", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("渲染传入的 entries", () => {
        renderPanel();
        assert.ok(screen.getByText("Explore"));
        assert.ok(screen.getByText("查找配置"));
    });

    it("collapses earlier-turn subagents with a count until expanded", async () => {
        renderPanel({
            messages: [
                { id: "u1", kind: "user", text: "old question", ts: 0 },
                asst("a1", [
                    agentTool({
                        id: "old",
                        args: { subagent_type: "Explore", description: "旧任务", prompt: "旧" },
                        details: { subSessionId: "sub-old", agentType: "Explore" },
                    }),
                ]),
                { id: "u2", kind: "user", text: "new question", ts: 1 },
                asst("a2", [
                    agentTool({
                        id: "new",
                        args: { subagent_type: "Explore", description: "新任务", prompt: "新" },
                        details: { subSessionId: "sub-new", agentType: "Explore" },
                    }),
                ]),
            ],
        });
        assert.ok(screen.getByText("新任务"));
        assert.equal(screen.queryByText("旧任务"), null);
        const toggle = screen.getByRole("button", { name: /subagents\.earlierGroup/ });
        assert.equal(toggle.getAttribute("aria-expanded"), "false");
        assert.equal(toggle.textContent?.includes("1"), true);

        await userEvent.click(toggle);
        assert.ok(screen.getByText("旧任务"));
        assert.equal(toggle.getAttribute("aria-expanded"), "true");
    });

    it("keeps current-turn avatar colors distinct and stable when toggling earlier history", async () => {
        const olderTools = Array.from({ length: 10 }, (_, i) =>
            agentTool({
                id: `old-${i}`,
                details: { subSessionId: `sub-old-${i}`, agentType: "Explore" },
            }),
        );
        const currentTools = ["call_12345", "call_12346", "call_12347", "call_12348"].map((id, i) =>
            agentTool({
                id,
                details: { subSessionId: `sub-new-${i}`, agentType: "reviewer" },
            }),
        );
        const { container } = renderPanel({
            messages: [
                { id: "u1", kind: "user", text: "old question", ts: 0 },
                asst("a1", olderTools),
                { id: "u2", kind: "user", text: "new question", ts: 1 },
                asst("a2", currentTools),
            ],
        });
        const currentColors = () =>
            Array.from(container.querySelectorAll(".subagent-card [data-avatar-color]"))
                .slice(0, 4)
                .map((el) => el.getAttribute("data-avatar-color"));

        const initial = currentColors();
        assert.equal(initial.length, 4);
        assert.equal(new Set(initial).size, 4);

        const toggle = screen.getByRole("button", { name: /subagents\.earlierGroup/ });
        await userEvent.click(toggle);
        assert.equal(container.querySelectorAll(".subagent-card").length, 14);
        assert.deepEqual(currentColors(), initial);
    });

    it("shows elapsed time for running and finished subagents", () => {
        const base = Date.now();
        renderPanel({
            messages: [
                asst("a1", [
                    agentTool({
                        id: "running",
                        status: "running",
                        details: {
                            subSessionId: "sub-1",
                            agentType: "Explore",
                            startedAt: base - 5_000,
                        },
                    }),
                    agentTool({
                        id: "finished",
                        status: "ok",
                        args: { subagent_type: "Plan", description: "完成任务", prompt: "完成" },
                        details: {
                            subSessionId: "sub-2",
                            agentType: "Plan",
                            startedAt: base - 125_000,
                            settledAt: base - 65_000,
                        },
                    }),
                ]),
            ],
        });
        assert.ok(screen.getByText(/^\d+s$/));
        assert.ok(screen.getByText("1m"));
    });

    it("无子代理时显示空态", () => {
        renderPanel({ messages: [] });
        assert.ok(screen.getByText("subagents.empty"));
    });

    it("无子代理时不显示「从上方选择」提示", () => {
        renderPanel({ messages: [] });
        assert.equal(screen.queryByText("subagents.selectPrompt"), null);
    });

    it("点击行触发 onSelect", async () => {
        const onSelect = vi.fn();
        renderPanel({ onSelect });
        await userEvent.click(screen.getByText("Explore"));
        assert.deepEqual(onSelect.mock.calls, [["sub-1"]]);
    });

    it("detached 行被禁用且不触发 onSelect", async () => {
        const onSelect = vi.fn();
        renderPanel({
            messages: [asst("m1", [agentTool({ details: undefined })])],
            onSelect,
        });
        const row = screen.getByRole("button", { name: /Explore/ });
        assert.equal((row as HTMLButtonElement).disabled, true);
        await userEvent.click(row);
        assert.equal(onSelect.mock.calls.length, 0);
    });

    it("搜索无命中显示 noMatch 而非 empty", async () => {
        renderPanel();
        await userEvent.click(screen.getByRole("button", { name: "pane.searchLabel" }));
        await userEvent.type(screen.getByRole("textbox", { name: "pane.searchLabel" }), "zzz");
        await waitFor(() => {
            assert.ok(screen.getByText("subagents.noMatch"));
        });
        assert.equal(screen.queryByText("subagents.empty"), null);
    });

    it("选中子代理后可以整体收起选择区域并重新展开", async () => {
        renderPanel({ selected: "sub-1", live: { "sub-1": [userMsg] } });
        assert.ok(screen.getByRole("button", { name: /Explore/ }));
        assert.ok(screen.getByText("子会话消息"));
        assert.equal(screen.getByRole("heading").textContent, "subagents.title");

        await userEvent.click(screen.getByRole("button", { name: "subagents.collapseList" }));
        assert.equal(screen.queryByRole("button", { name: /Explore/ }), null);
        assert.ok(screen.getByText("子会话消息"));
        const heading = screen.getByRole("heading").textContent ?? "";
        assert.equal(heading.includes("subagents.title"), true);
        assert.equal(heading.includes("Explore"), true);
        assert.equal(heading.includes("查找配置"), true);

        await userEvent.click(screen.getByRole("button", { name: "subagents.expandList" }));
        assert.ok(screen.getByRole("button", { name: /Explore/ }));
        assert.equal(screen.getByRole("heading").textContent, "subagents.title");
        assert.ok(screen.getByRole("button", { name: "subagents.collapseList" }));
    });

    it("取消选中后重新选中子代理时列表保持展开", async () => {
        const messages = [asst("m1", [agentTool()])];
        const scene = (selected: string | null) => (
            <SubagentProvider
                cwd="/proj"
                loadSubagentHistory={async () => {}}
                liveMessagesFor={() => []}
                historyMessagesFor={() => []}
                openInPanel={() => {}}
            >
                <SubagentPanel
                    entries={deriveSubagents(messages)}
                    open={true}
                    selectedSubSessionId={selected}
                    onSelect={() => {}}
                    onClose={() => {}}
                />
            </SubagentProvider>
        );
        const { rerender } = render(scene("sub-1"));
        await userEvent.click(screen.getByRole("button", { name: "subagents.collapseList" }));
        assert.equal(screen.queryByRole("button", { name: /Explore/ }), null);
        rerender(scene(null));
        assert.ok(screen.getByRole("button", { name: /Explore/ }));
        rerender(scene("sub-1"));
        assert.ok(screen.getByRole("button", { name: /Explore/ }));
        assert.ok(screen.getByRole("button", { name: "subagents.collapseList" }));
    });

    it("停止态使用独立的可访问状态标签", () => {
        renderPanel({
            messages: [
                asst("m1", [
                    agentTool({
                        status: "error",
                        details: { subSessionId: "sub-1", agentType: "Explore", status: "aborted" },
                    }),
                ]),
            ],
        });
        assert.ok(screen.getByText("subagents.status.aborted"));
    });

    it("未选中子代理时保留子代理标题、不展示数目且不显示收起按钮", () => {
        renderPanel();
        assert.equal(screen.queryByRole("button", { name: "subagents.collapseList" }), null);
        assert.equal(screen.queryByRole("button", { name: "subagents.expandList" }), null);
        assert.equal(screen.getByRole("heading").textContent, "subagents.title");
    });
});

describe("SubagentPanel — 详情", () => {
    it("未选中时提示从上方选择", () => {
        renderPanel();
        assert.ok(screen.getByText("subagents.selectPrompt"));
    });

    it("选中后渲染 prompt 与 live 消息", () => {
        renderPanel({ selected: "sub-1", live: { "sub-1": [userMsg] } });
        assert.ok(screen.getByText("subagents.promptLabel"));
        assert.ok(screen.getByText("去找配置"));
        assert.ok(screen.getByText("子会话消息"));
    });

    it("live 为空时触发 loadSubagentHistory 一次", async () => {
        const loadHistory = vi.fn(async () => {});
        renderPanel({ selected: "sub-1", loadHistory });
        await waitFor(() => {
            assert.deepEqual(loadHistory.mock.calls, [["sub-1"]]);
        });
    });

    it("live 非空时仍补齐历史，避免仅显示续聊的增量消息", async () => {
        const loadHistory = vi.fn(async () => {});
        renderPanel({ selected: "sub-1", live: { "sub-1": [userMsg] }, loadHistory });
        await waitFor(() => assert.equal(loadHistory.mock.calls.length, 1));
    });

    it("加载成功但子会话为空 → noMessages（区别于失败）", async () => {
        renderPanel({ selected: "sub-1", loadHistory: async () => {} });
        await waitFor(() => {
            assert.ok(screen.getByText("subagents.noMessages"));
        });
        assert.equal(screen.queryByText(/subagents.historyFailed/), null);
    });

    it("加载失败显示错误 + 重试按钮，重试会再次调用", async () => {
        const loadHistory = vi
            .fn<(id: string) => Promise<void>>()
            .mockRejectedValueOnce(new Error("boom"))
            .mockResolvedValueOnce(undefined);
        renderPanel({ selected: "sub-1", loadHistory });

        await waitFor(() => {
            assert.ok(screen.getByText("subagents.retry"));
        });
        await userEvent.click(screen.getByText("subagents.retry"));
        await waitFor(() => {
            assert.equal(loadHistory.mock.calls.length, 2);
        });
    });

    it("history 有内容时渲染它（live 为空）", async () => {
        renderPanel({ selected: "sub-1", history: { "sub-1": [userMsg] } });
        await waitFor(() => {
            assert.ok(screen.getByText("子会话消息"));
        });
    });

    it("选中项指向不存在的 id → 回落到选择提示，不留残影", () => {
        renderPanel({ selected: "does-not-exist" });
        assert.ok(screen.getByText("subagents.selectPrompt"));
    });

    it("运行中拉到的半截历史会在 settled 后再拉一次", async () => {
        // 复现：claude-code 子代理没有 live 事件流；面板在运行中打开时只拉
        // 到 prompt 一条，运行结束后若不重拉就一直停在半截。
        const loadHistory = vi.fn(async () => {});
        const history: Record<string, UiMessage[]> = { "sub-1": [userMsg] };
        const renderWith = (status: UiToolCall["status"]) =>
            render(
                <SubagentProvider
                    cwd="/proj"
                    loadSubagentHistory={loadHistory}
                    liveMessagesFor={() => []}
                    historyMessagesFor={(id) => history[id] ?? []}
                    openInPanel={() => {}}
                >
                    <SubagentPanel
                        entries={deriveSubagents([asst("m1", [agentTool({ status })])])}
                        open={true}
                        selectedSubSessionId="sub-1"
                        onSelect={() => {}}
                        onClose={() => {}}
                    />
                </SubagentProvider>,
            );
        const { rerender } = renderWith("running");
        await waitFor(() => {
            assert.equal(loadHistory.mock.calls.length, 1);
        });
        history["sub-1"] = [
            userMsg,
            { id: "cm2", kind: "assistant", text: "完成了", ts: 1, tools: [], thinking: [] },
        ];
        rerender(
            <SubagentProvider
                cwd="/proj"
                loadSubagentHistory={loadHistory}
                liveMessagesFor={() => []}
                historyMessagesFor={(id) => history[id] ?? []}
                openInPanel={() => {}}
            >
                <SubagentPanel
                    entries={deriveSubagents([asst("m1", [agentTool({ status: "ok" })])])}
                    open={true}
                    selectedSubSessionId="sub-1"
                    onSelect={() => {}}
                    onClose={() => {}}
                />
            </SubagentProvider>,
        );
        // The settled re-pull runs after the rerender's effects flush; under
        // parallel load the default 1s waitFor budget is too tight.
        await waitFor(
            () => {
                assert.equal(loadHistory.mock.calls.length, 2);
            },
            { timeout: 5000 },
        );
        await waitFor(() => {
            assert.ok(screen.getByText("完成了"));
        });
    });

    it("选中详情挂载期间持有子会话缓存，卸载时释放", async () => {
        const released: string[] = [];
        const holdSubagentSession = vi.fn((id: string) => {
            return () => {
                released.push(id);
            };
        });
        const view = renderPanel({ selected: "sub-1", holdSubagentSession });
        await waitFor(() => {
            assert.deepEqual(holdSubagentSession.mock.calls, [["sub-1"]]);
        });
        view.unmount();
        assert.deepEqual(released, ["sub-1"]);
    });

    it("长 transcript 只挂载尾部，并可展开更早的消息", async () => {
        renderPanel({ selected: "sub-1", live: { "sub-1": longConversation(60) } });
        assert.ok(screen.getByText("question 59"));
        assert.equal(screen.queryByText("question 20"), null);
        assert.equal(screen.queryByText("question 0"), null);

        await userEvent.click(screen.getByRole("button", { name: /message\.showEarlier/ }));
        assert.ok(await screen.findByText("question 20"));
        assert.equal(screen.queryByText("question 0"), null);
    });

    it("history 到达不会重置用户已展开的消息窗口", async () => {
        const messages = longConversation(60);
        const live: Record<string, UiMessage[]> = { "sub-1": messages };
        const history: Record<string, UiMessage[]> = {};
        const loadHistory = async () => {};
        const scene = () => (
            <SubagentProvider
                cwd="/proj"
                loadSubagentHistory={loadHistory}
                liveMessagesFor={(id) => live[id] ?? []}
                historyMessagesFor={(id) => history[id] ?? []}
                openInPanel={() => {}}
            >
                <SubagentPanel
                    entries={deriveSubagents([asst("m1", [agentTool()])])}
                    open={true}
                    selectedSubSessionId="sub-1"
                    onSelect={() => {}}
                    onClose={() => {}}
                />
            </SubagentProvider>
        );
        const view = render(scene());
        await userEvent.click(screen.getByRole("button", { name: /message\.showEarlier/ }));
        assert.ok(await screen.findByText("question 20"));

        history["sub-1"] = messages;
        view.rerender(scene());
        assert.ok(screen.getByText("question 20"));
        assert.ok(screen.getByText("question 59"));
    });

    it("history 在用户未展开时到达会把窗口重置到尾部", () => {
        const messages = longConversation(60);
        const live: Record<string, UiMessage[]> = {
            "sub-1": [{ id: "seed", kind: "user", text: "seed", ts: 0 }],
        };
        const history: Record<string, UiMessage[]> = {};
        const loadHistory = async () => {};
        const scene = () => (
            <SubagentProvider
                cwd="/proj"
                loadSubagentHistory={loadHistory}
                liveMessagesFor={(id) => live[id] ?? []}
                historyMessagesFor={(id) => history[id] ?? []}
                openInPanel={() => {}}
            >
                <SubagentPanel
                    entries={deriveSubagents([asst("m1", [agentTool()])])}
                    open={true}
                    selectedSubSessionId="sub-1"
                    onSelect={() => {}}
                    onClose={() => {}}
                />
            </SubagentProvider>
        );
        const view = render(scene());
        assert.ok(screen.getByText("seed"));

        live["sub-1"] = messages;
        history["sub-1"] = messages;
        view.rerender(scene());
        assert.ok(screen.getByText("question 59"));
        assert.equal(screen.queryByText("question 20"), null);
    });

    it("同毫秒同类型消息不会产生重复渲染 key", () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            renderPanel({
                selected: "sub-1",
                live: {
                    "sub-1": [
                        {
                            id: "a-1",
                            kind: "assistant",
                            text: "first",
                            ts: 1,
                            tools: [],
                            thinking: [],
                        },
                        {
                            id: "a-2",
                            kind: "assistant",
                            text: "second",
                            ts: 1,
                            tools: [],
                            thinking: [],
                        },
                    ],
                },
            });
            assert.ok(screen.getByText("first"));
            assert.ok(screen.getByText("second"));
            assert.equal(
                consoleError.mock.calls.some((call) => String(call[0]).includes("same key")),
                false,
            );
        } finally {
            consoleError.mockRestore();
        }
    });

    it("live 替换为 history 时保留已渲染的消息节点", () => {
        const live: Record<string, UiMessage[]> = {
            "sub-1": [
                {
                    id: "live-asst-1",
                    kind: "assistant",
                    text: "live report",
                    ts: 1,
                    tools: [],
                    thinking: [],
                },
            ],
        };
        const history: Record<string, UiMessage[]> = {};
        const loadHistory = async () => {};
        const scene = () => (
            <SubagentProvider
                cwd="/proj"
                loadSubagentHistory={loadHistory}
                liveMessagesFor={(id) => live[id] ?? []}
                historyMessagesFor={(id) => history[id] ?? []}
                openInPanel={() => {}}
            >
                <SubagentPanel
                    entries={deriveSubagents([asst("m1", [agentTool()])])}
                    open={true}
                    selectedSubSessionId="sub-1"
                    onSelect={() => {}}
                    onClose={() => {}}
                />
            </SubagentProvider>
        );
        const view = render(scene());
        const node = view.container.querySelector(".message.assistant");
        assert.ok(node);
        assert.equal(node.textContent, "live report");

        live["sub-1"] = [];
        history["sub-1"] = [
            {
                id: "history-entry",
                kind: "assistant",
                text: "full report",
                ts: 1,
                tools: [],
                thinking: [],
            },
        ];
        view.rerender(scene());
        assert.equal(view.container.querySelector(".message.assistant"), node);
        assert.equal(node.textContent, "full report");
    });
});

describe("SubagentPanel — 自动滚动", () => {
    it("选中子代理的新消息到达时详情区滚到底部", async () => {
        const scrolls: number[] = [];
        const proto = HTMLElement.prototype as unknown as {
            scrollTo: (opts: ScrollToOptions) => void;
        };
        const original = proto.scrollTo;
        proto.scrollTo = function (this: HTMLElement, opts: ScrollToOptions) {
            if (this.classList.contains("subagent-panel-detail")) scrolls.push(opts.top ?? 0);
        };
        try {
            const live: Record<string, UiMessage[]> = { "sub-1": [userMsg] };
            const view = renderPanel({ selected: "sub-1", live });
            const mountScrolls = scrolls.length;
            assert.ok(mountScrolls > 0, "snaps to the bottom when a subagent is selected");

            live["sub-1"] = [userMsg, { id: "cm2", kind: "user", text: "第二条", ts: 1 }];
            view.rerender(
                <SubagentProvider
                    cwd="/proj"
                    loadSubagentHistory={async () => {}}
                    liveMessagesFor={(id) => live[id] ?? []}
                    historyMessagesFor={() => []}
                    openInPanel={() => {}}
                >
                    <SubagentPanel
                        entries={deriveSubagents([asst("m1", [agentTool()])])}
                        open={true}
                        selectedSubSessionId="sub-1"
                        onSelect={() => {}}
                        onClose={() => {}}
                    />
                </SubagentProvider>,
            );
            await screen.findByText("第二条");
            await waitFor(() => assert.ok(scrolls.length > mountScrolls));
        } finally {
            proto.scrollTo = original;
        }
    });
});

test("each completed continuation reloads the child even when the panel already has a live tail", async () => {
    const load = vi.fn(async () => {});
    const live: UiMessage[] = [{ id: "tail", kind: "user", ts: 1, text: "live tail" }];
    const scene = (runId: string) => {
        const messages: UiMessage[] = [
            {
                id: "parent",
                kind: "assistant",
                ts: 1,
                text: "",
                thinking: [],
                tools: [
                    {
                        id: "spawn",
                        name: "agent",
                        args: { subagent_type: "reviewer" },
                        status: "ok",
                        details: { subSessionId: "child" },
                    },
                    {
                        id: `send-${runId}`,
                        name: "chatToAgent",
                        args: { subSessionId: "child" },
                        status: "ok",
                        details: { subSessionId: "child", status: "completed", runId },
                    },
                ],
            },
        ];
        return (
            <SubagentProvider
                cwd="/w"
                loadSubagentHistory={load}
                liveMessagesFor={() => live}
                historyMessagesFor={() => []}
                openInPanel={() => {}}
            >
                <SubagentPanel
                    entries={deriveSubagents(messages)}
                    open
                    selectedSubSessionId="child"
                    onSelect={() => {}}
                    onClose={() => {}}
                />
            </SubagentProvider>
        );
    };
    const view = render(scene("run-1"));
    await waitFor(() => assert.equal(load.mock.calls.length, 1));
    view.rerender(scene("run-2"));
    await waitFor(() => assert.equal(load.mock.calls.length, 2));
    assert.ok(screen.getByText("live tail"));
});
