/**
 * shell tool view: args.command + stringifyResult resultText in dark terminal style with fixed "$ <cmd>" header (sidecar picks interpreter itself, args carry no shell kind).
 */

import { ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { useT } from "../../i18n/useI18n";
import { truncate } from "./_util";
import { type ToolViewProps, type ToolViewSpec, toolViews } from "./registry";

/** Truncate the command string (default 200 chars) so the folded card still shows its semantics. */
function trimCmd(s: string, max = 200): string {
    return truncate(s, max);
}

/** Truncate the command result. */
function trimResult(s: string, max = 480): string {
    return truncate(s, max);
}

interface ShellDetails {
    sandboxed?: boolean;
    sandboxBackend?: string;
    sandboxBypassed?: boolean;
    sandboxBlocked?: boolean;
}

function ShellToolView({ tool }: ToolViewProps) {
    const { t } = useT();
    const args = (tool.args ?? {}) as { command?: unknown };
    const command = typeof args.command === "string" ? args.command : "";
    const isRunning = tool.status === "running";
    const details = (tool.details ?? {}) as ShellDetails;

    const sandboxBadge = details.sandboxBlocked ? (
        <span
            className="tool-card-shell-sandbox tool-card-shell-sandbox--blocked"
            title={t("toolView.shellSandboxBlocked")}
            aria-label={t("toolView.shellSandboxBlocked")}
        >
            <ShieldAlert size={12} aria-hidden="true" />
        </span>
    ) : details.sandboxBypassed ? (
        <span
            className="tool-card-shell-sandbox tool-card-shell-sandbox--bypassed"
            title={t("toolView.shellSandboxBypassed")}
            aria-label={t("toolView.shellSandboxBypassed")}
        >
            <ShieldOff size={12} aria-hidden="true" />
        </span>
    ) : details.sandboxed ? (
        <span
            className="tool-card-shell-sandbox tool-card-shell-sandbox--active"
            title={
                details.sandboxBackend && details.sandboxBackend !== "none"
                    ? t("toolView.shellSandboxedBackend", { backend: details.sandboxBackend })
                    : t("toolView.shellSandboxed")
            }
            aria-label={
                details.sandboxBackend && details.sandboxBackend !== "none"
                    ? t("toolView.shellSandboxedBackend", { backend: details.sandboxBackend })
                    : t("toolView.shellSandboxed")
            }
        >
            <ShieldCheck size={12} aria-hidden="true" />
        </span>
    ) : null;

    return (
        <>
            {command.length > 0 && (
                <div className="tool-card-shell-cmd" aria-label="command">
                    <span className="tool-card-shell-prompt" aria-hidden="true">
                        ${" "}
                    </span>
                    <span className="tool-card-shell-cmd-text">{trimCmd(command)}</span>
                    {sandboxBadge}
                </div>
            )}
            {tool.resultText && (
                <pre className={`tool-card-shell-result ${isRunning ? "streaming" : ""} ui-enter`}>
                    {trimResult(tool.resultText)}
                </pre>
            )}
            {isRunning && !tool.resultText && <div className="tool-card-shell-empty">running…</div>}
        </>
    );
}

// The command already leads the body, so the head repeating it adds nothing.
// Registered as "shell" — the sidecar's tool name (createShellTool). The
// earlier "bash" / "powershell" keys never matched a real tool, so this view
// had never rendered and shell cards fell back to the default body.
const shellSpec: ToolViewSpec = { summary: () => null, body: ShellToolView };

toolViews.shell = shellSpec;
