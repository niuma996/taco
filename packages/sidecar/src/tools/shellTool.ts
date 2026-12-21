/**
 * shell tool — unified host shell execution.
 *
 * Fixed Git inspections run directly with controlled arguments and environment.
 * Otherwise, on non-Windows platforms it runs commands through the system shell (bash/sh).
 * On Windows it runs `powershell.exe -NoProfile -Command`. Non-zero exits are
 * returned, not thrown, so the model can decide how to respond.
 */

import type { CommandPermissionDenialReason, SandboxBackend } from "@taco-ai/protocol";
import type { Static } from "typebox";
import { Type } from "typebox";
import { fixedGitInspection, gitArguments, gitEnvironment } from "../git/gitProcess.ts";
import { denialGuidance } from "../permissions/denialGuidance.ts";
import type { PermissionBroker } from "../permissions/permissionBroker.ts";
import type {
    AgentHarnessTool,
    Context,
    ExecutionToolContext,
    TextContent,
} from "../runtime/pi/types.ts";
import type { SandboxManager } from "../sandbox/sandboxManager.ts";
import type { SandboxPolicy } from "../sandbox/types.ts";
import type { TacoToolContext } from "./context.ts";
import { DEFAULT_TIMEOUT_MS, runShell } from "./shell.ts";

export type ShellTool = AgentHarnessTool<ExecutionToolContext>;

export type ShellSandboxResolver = (
    ctx: ExecutionToolContext & Partial<TacoToolContext>,
) => { manager: SandboxManager; policy: SandboxPolicy } | undefined;

const shellSchema = Type.Object({
    command: Type.String({ description: "The shell command to execute." }),
    timeout: Type.Optional(
        Type.Number({ description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}).` }),
    ),
    description: Type.Optional(
        Type.String({
            description:
                "Short description of what this command does; shown in the desktop tool card, not executed.",
        }),
    ),
});

type ShellToolResult = {
    content: TextContent[];
    details: {
        exitCode: number;
        interrupted: boolean;
        sandboxed?: boolean;
        sandboxBackend?: SandboxBackend;
        sandboxBypassed?: boolean;
        sandboxBlocked?: boolean;
        sandboxDenied?: boolean;
        reason?:
            | "permission_denied"
            | "permission_timeout"
            | "permission_aborted"
            | "permission_no_approver"
            | "permission_im_channel"
            | "permission_unattended_bot";
    };
    isError: boolean;
};

/**
 * Build the denial result for a `CommandPermissionDecision`.
 *
 * The text is shared with every other tool that goes through the permission
 * broker (see `permissions/denialGuidance.ts`) — a model that learns "a
 * denial is final" from one tool should not have to relearn it from
 * another.
 *
 * A `user_denied` routes the model to `askUser`, with a fallback for
 * subagents (which have no `askUser` — this tool cannot tell which kind of
 * session it runs in); an `undefined` reason means the command was blocked
 * by policy before any UI (deny rule, read-only broker, IM channel), where
 * there is no user to ask — so that path explains and stops instead.
 */
function deniedResult(reason: CommandPermissionDenialReason | undefined): ShellToolResult {
    const text = denialGuidance(reason, {
        action: "this command",
        alternativeRoutes:
            "a different command, a pipeline, or another tool (`write`/`edit`) that has the same effect",
    });
    return {
        content: [{ type: "text", text }],
        details: { exitCode: -1, interrupted: false, reason: denialReasonCode(reason) },
        isError: true,
    };
}

/** The machine-readable denial code carried in the tool result's details. */
function denialReasonCode(
    reason: CommandPermissionDenialReason | undefined,
): ShellToolResult["details"]["reason"] {
    if (reason === "timeout") return "permission_timeout";
    if (reason === "aborted") return "permission_aborted";
    if (reason === "no_approver") return "permission_no_approver";
    if (reason === "im_channel") return "permission_im_channel";
    if (reason === "unattended_bot") return "permission_unattended_bot";
    return "permission_denied";
}

type ShellToolInput = Static<typeof shellSchema>;

/**
 * Prefix a PowerShell command with statements that force UTF-8 output.
 *
 * Windows consoles default to the OEM code page (cp936/GBK on zh-CN, cp437 on
 * en-US). Without this, PowerShell writes non-UTF-8 bytes — including
 * localised error text like "无法将 'x' 项识别为..." — which the sidecar then
 * decodes as UTF-8, producing mojibake. Setting `[Console]::OutputEncoding`
 * makes PowerShell and the native commands it launches emit UTF-8, so the
 * sidecar's UTF-8 decode (see shell.ts) is correct.
 *
 * `chcp` is intentionally omitted: it changes the console code page, which has
 * no effect when stdout is a pipe (as it is here). Setting the .NET encoding
 * objects is the mechanism that actually works for piped output.
 *
 * Windows-only. Unix commands run unchanged through the other runShell branch.
 */
function withUtf8Output(command: string): string {
    const preamble =
        "$OutputEncoding = [System.Text.Encoding]::UTF8; " +
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ";
    return preamble + command;
}

function getShellDescription(): string {
    if (process.platform === "win32") {
        return [
            "Execute a PowerShell command on Windows (synchronous; output truncated at 1MB, default timeout 120s).",
            "",
            "Usage:",
            "- Prefer dedicated tools (`read`, `write`, `edit`, `grep`, `glob`) when one fits; use `shell` for builds, tests, git, package managers, and shell-only tasks.",
            "- Do NOT run interactive commands or processes that never exit on their own (dev servers, file watchers, `tail -f`, interactive REPLs) — `shell` has no background mode and will hang until timeout.",
            "",
            "Approval-friendly command shapes (the permission checker analyzes commands statically; constructs it cannot inspect always require approval):",
            "- Avoid multi-line here-strings (`@' ... '@`) — write the script to a file first and run it.",
            "- Prefer simple, direct invocations with literal arguments over dynamic expressions, subexpressions (`$(...)`), or wrapper loops.",
        ].join("\n");
    }
    return [
        "Execute a shell command on the host via bash/sh (synchronous; output truncated at 1MB, default timeout 120s).",
        "",
        "Usage:",
        "- Prefer dedicated tools (`read`, `write`, `edit`, `grep`, `glob`) when one fits; use `shell` for builds, tests, git, package managers, and shell-only tasks.",
        "- Do NOT run interactive commands or processes that never exit on their own (dev servers, file watchers, `tail -f`, interactive REPLs) — `shell` has no background mode and will hang until timeout.",
        "",
        "Approval-friendly command shapes (the permission checker analyzes commands statically; constructs it cannot inspect always require approval):",
        "- Avoid here-documents (`<<`) — write the script to a file first and run it, or pass short code inline with `-c`.",
        "- Avoid command substitution (`$(...)` / backticks), variable expansion (`$VAR`), shell loops, and wrapper utilities (`xargs`, `env`, `eval`) when a direct invocation works.",
        "- Prefer standalone commands with explicit literal paths or simple globs (e.g. `ls src/*`, `wc -l src/*.ts`).",
    ].join("\n");
}

/** Construct the unified shell tool. cwd comes from context.env.cwd. */
export function createShellTool(opts?: {
    permissionBroker?: PermissionBroker;
    sessionId?: string;
    resolveSandbox?: ShellSandboxResolver;
}): ShellTool {
    return {
        name: "shell",
        label: "shell",
        description: getShellDescription(),
        parameters: shellSchema,
        executionMode: "sequential",
        taco: {
            promptSummary:
                "Run a host shell command for builds, tests, git, and shell-only tasks — prefer dedicated file tools when one fits.",
            mutates: true,
        },
        async execute(
            toolCallId: string,
            params: ShellToolInput,
            _onUpdate: unknown,
            toolContext: ExecutionToolContext & Partial<TacoToolContext>,
            _invocation: unknown,
            piContext: Context,
        ): Promise<ShellToolResult> {
            const { env } = toolContext;
            // pi 0.85 carries cancellation on the Context rather than a
            // dedicated parameter.
            const signal = piContext.abortSignal;
            const sandbox = opts?.resolveSandbox?.(toolContext);
            if (sandbox?.policy.requireSandbox) {
                const blocked = await sandbox.manager.checkRequiredSandbox(sandbox.policy);
                if (blocked) {
                    return {
                        content: [{ type: "text", text: `[sandbox: ${blocked.blockReason}]` }],
                        details: {
                            exitCode: -1,
                            interrupted: false,
                            sandboxed: false,
                            sandboxBackend: blocked.backend,
                            sandboxBlocked: true,
                        },
                        isError: true,
                    };
                }
            }
            if (opts?.permissionBroker && opts.sessionId) {
                const decision = await opts.permissionBroker.evaluateAndRequest({
                    sessionId: opts.sessionId,
                    toolCallId,
                    command: params.command,
                    cwd: env.cwd,
                    signal,
                });
                if (!decision.approved) {
                    return deniedResult(decision.denialReason);
                }
            }
            const inspection = fixedGitInspection(params.command);
            const runStandard = (activeSandbox?: {
                manager: SandboxManager;
                policy: SandboxPolicy;
            }) => {
                const execution = {
                    cwd: env.cwd,
                    timeoutMs: params.timeout,
                    signal,
                    ...(activeSandbox ? { sandbox: activeSandbox } : {}),
                };
                return process.platform === "win32"
                    ? runShell(
                          "powershell.exe",
                          ["-NoProfile", "-Command", withUtf8Output(params.command)],
                          execution,
                      )
                    : runShell(params.command, null, execution);
            };
            const result = inspection
                ? await runShell("git", gitArguments(env.cwd, inspection), {
                      cwd: env.cwd,
                      timeoutMs: params.timeout,
                      signal,
                      ...(sandbox
                          ? {
                                sandbox: {
                                    manager: sandbox.manager,
                                    policy: { ...sandbox.policy, readOnly: true },
                                },
                            }
                          : {}),
                      env: { ...gitEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
                  })
                : await runStandard(sandbox);

            if (
                !inspection &&
                result.isError &&
                !result.details.interrupted &&
                result.details.sandboxed === true &&
                result.details.sandboxDenied === true &&
                sandbox &&
                !sandbox.policy.readOnly &&
                !sandbox.policy.requireSandbox &&
                opts?.permissionBroker &&
                opts.sessionId &&
                !signal?.aborted
            ) {
                const bypass = await opts.permissionBroker.requestSandboxBypassApproval({
                    sessionId: opts.sessionId,
                    toolCallId,
                    command: params.command,
                    backend: result.details.sandboxBackend,
                    signal,
                });
                if (bypass.approved) {
                    const retry = await runStandard(undefined);
                    return {
                        content: retry.content,
                        details: {
                            ...retry.details,
                            sandboxed: false,
                            sandboxBypassed: true,
                        },
                        isError: retry.isError,
                    };
                }
                if (
                    bypass.denialReason === "user_denied" ||
                    bypass.denialReason === "timeout" ||
                    bypass.denialReason === "aborted"
                ) {
                    const outcome =
                        bypass.denialReason === "user_denied"
                            ? "denied by the user"
                            : bypass.denialReason;
                    const note = `[sandbox: one-time unsandboxed retry was ${outcome}; do not retry outside the sandbox]`;
                    return {
                        content: [...result.content, { type: "text", text: note }],
                        details: result.details,
                        isError: result.isError,
                    };
                }
            }
            return {
                content: result.content,
                details: result.details,
                isError: result.isError,
            };
        },
    };
}
