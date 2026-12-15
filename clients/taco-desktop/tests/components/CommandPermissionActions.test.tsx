/**
 * Tool-card approval buttons are gated by the workspace pending table, not the
 * card's status: a background spawn's card is `ok` while its child still waits,
 * and an aborted turn's card must lose its buttons once the resolved push lands.
 */
import { strict as assert } from "node:assert";
import { asSessionId, asToolCallId, type CommandPermissionRequest } from "@taco-ai/protocol";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CommandPermissionPrompt } from "../../src/components/CommandPermissionPrompt";
import { Message } from "../../src/components/Message";
import * as useI18n from "../../src/i18n/useI18n";
import type { UiMessage, UiToolCall } from "../../src/lib/chat/chatUtils";

vi.spyOn(useI18n, "useT").mockReturnValue({
    t: (key: string) => key,
} as unknown as ReturnType<typeof useI18n.useT>);

afterEach(cleanup);

const request: CommandPermissionRequest = {
    requestId: "req-1",
    sessionId: asSessionId("s1"),
    toolCallId: asToolCallId("tc-1"),
    command: "rm -rf build",
    kind: "command",
    evaluation: { behavior: "ask", risk: "destructive", reason: "deletes a directory" },
};

function assistant(status: UiToolCall["status"]): UiMessage {
    return {
        id: "a1",
        kind: "assistant",
        text: "",
        ts: 1,
        thinking: [],
        tools: [
            {
                id: "tc-1",
                name: "agent",
                args: {},
                status,
                details: { commandPermission: request },
            },
        ],
    };
}

const allowOnce = () => screen.queryByText("settings.permissionsAllowOnce");

describe("CommandPermissionActions gate", () => {
    it("shows buttons on a settled card while the request is pending", () => {
        render(
            <Message
                m={assistant("ok")}
                onCommandPermission={() => {}}
                pendingPermissionRequests={{ "req-1": request }}
            />,
        );
        assert.ok(allowOnce());
    });

    it("hides buttons once the request leaves the table, even if the card is running", () => {
        render(
            <Message
                m={assistant("running")}
                onCommandPermission={() => {}}
                pendingPermissionRequests={{}}
            />,
        );
        assert.equal(allowOnce(), null);
    });

    it("falls back to card status when no table is supplied", () => {
        render(<Message m={assistant("running")} onCommandPermission={() => {}} />);
        assert.ok(allowOnce());
    });
});

describe("CommandPermissionPrompt persistent approvals", () => {
    it("allows persistent approval for a non-blacklisted command regardless of risk", () => {
        render(<CommandPermissionPrompt request={request} onResolve={() => {}} />);
        expect(
            (
                screen.getByRole("button", {
                    name: "settings.permissionsAlwaysAllow",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(false);
        expect(
            (
                screen.getByRole("button", {
                    name: "settings.permissionsAllowSession",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(false);
    });

    it("only offers one-time approval when a command matches the blacklist", () => {
        const blacklisted = {
            ...request,
            evaluation: {
                ...request.evaluation,
                risk: "readOnly" as const,
                matchedList: "deny" as const,
            },
        };
        render(<CommandPermissionPrompt request={blacklisted} onResolve={() => {}} />);
        expect(
            (
                screen.getByRole("button", {
                    name: "settings.permissionsAlwaysAllow",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(true);
        expect(
            (
                screen.getByRole("button", {
                    name: "settings.permissionsAllowSession",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(true);
        expect(
            (
                screen.getByRole("button", {
                    name: "settings.permissionsAllowOnce",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(false);
    });
});

describe("CommandPermissionPrompt plan-write approval", () => {
    const planWrite: CommandPermissionRequest = {
        ...request,
        kind: "planWrite",
        command: "plan write: /ws/docs/plan.md",
        writePath: "/ws/docs/plan.md",
        evaluation: {
            behavior: "ask",
            risk: "workspaceWrite",
            reason: "plan mode allows only the plan document to be written",
            persistentAllowed: false,
        },
    };

    it("shows the target path instead of a command line", () => {
        render(<CommandPermissionPrompt request={planWrite} onResolve={() => {}} />);
        assert.ok(screen.getByText("/ws/docs/plan.md"));
        assert.ok(screen.getByText(/planWrite\.risk/));
    });

    it("offers only one-time approval", () => {
        render(<CommandPermissionPrompt request={planWrite} onResolve={() => {}} />);
        expect(
            screen.queryByRole("button", { name: "settings.permissionsAlwaysAllow" }),
        ).toBeNull();
        expect(
            screen.queryByRole("button", { name: "settings.permissionsAllowSession" }),
        ).toBeNull();
        assert.ok(allowOnce());
    });
});

it("disables persistent approval for unsupported syntax", () => {
    render(
        <CommandPermissionPrompt
            request={{
                ...request,
                evaluation: { ...request.evaluation, persistentAllowed: false },
            }}
            onResolve={() => {}}
        />,
    );
    expect(
        (
            screen.getByRole("button", {
                name: "settings.permissionsAlwaysAllow",
            }) as HTMLButtonElement
        ).disabled,
    ).toBe(true);
    expect(
        (
            screen.getByRole("button", {
                name: "settings.permissionsAllowSession",
            }) as HTMLButtonElement
        ).disabled,
    ).toBe(true);
});

describe("CommandPermissionPrompt triggering command", () => {
    it("does not repeat the whole command as the triggering sub-command", () => {
        render(
            <CommandPermissionPrompt
                request={{
                    ...request,
                    evaluation: { ...request.evaluation, triggeringCommand: "rm -rf build" },
                }}
                onResolve={() => {}}
            />,
        );
        expect(screen.queryByText(/settings\.permissionsTriggeringCommand/)).toBeNull();
    });

    it("shows the sub-command when the prompt covers a compound command", () => {
        render(
            <CommandPermissionPrompt
                request={{
                    ...request,
                    command: "git status && rm -rf build",
                    evaluation: { ...request.evaluation, triggeringCommand: "rm -rf build" },
                }}
                onResolve={() => {}}
            />,
        );
        expect(screen.getByText(/settings\.permissionsTriggeringCommand/)).toBeTruthy();
    });
});

describe("CommandPermissionPrompt config changes", () => {
    const configRequest: CommandPermissionRequest = {
        requestId: "req-cfg",
        sessionId: asSessionId("s1"),
        toolCallId: asToolCallId("tc-1"),
        command: "config: defaultModel",
        evaluation: {
            behavior: "ask",
            risk: "workspaceWrite",
            reason: "changes the global taco configuration",
            persistentAllowed: false,
        },
        kind: "config",
        configFields: ["defaultModel", "thinkingLevel"],
    };

    it("lists the fields being changed instead of a command", () => {
        render(<CommandPermissionPrompt request={configRequest} onResolve={() => {}} />);
        expect(screen.getByText("defaultModel")).toBeTruthy();
        expect(screen.getByText("thinkingLevel")).toBeTruthy();
    });

    it("offers only one-time approval — a config change has no session scope", () => {
        render(<CommandPermissionPrompt request={configRequest} onResolve={() => {}} />);
        expect(
            (
                screen.getByRole("button", {
                    name: "settings.permissionsAllowOnce",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(false);
        expect(
            screen.queryByRole("button", { name: "settings.permissionsAllowSession" }),
        ).toBeNull();
        expect(
            screen.queryByRole("button", { name: "settings.permissionsAlwaysAllow" }),
        ).toBeNull();
    });
});
