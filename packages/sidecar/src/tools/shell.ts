/**
 * shell exec primitive used by the unified `shell` tool.
 * Unified spawn + timeout + output truncation.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SandboxBackend, SandboxIsolationLevel } from "@taco-ai/protocol";
import { HIDDEN_WINDOWS_SPAWN } from "../lib/hiddenWindowsSpawn.ts";
import { isInjectedEnvKey, scrubbedProcessEnv } from "../runtime/models/providerKeyStore.ts";
import type { TextContent } from "../runtime/pi/types.ts";
import type { SandboxManager } from "../sandbox/sandboxManager.ts";
import type { SandboxPolicy, SandboxWrapResult } from "../sandbox/types.ts";

export const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB
/** How long `close` still gets after SIGKILL before the wait is abandoned. */
const FORCE_SETTLE_DELAY_MS = 500;
const SANDBOX_WRAPPER_ERROR_RE = /(?:sandbox-exec:|bwrap:|taco-win-sandbox:)/i;
const SANDBOX_SEATBELT_FS_DENY_RE =
    /Read-only file system|\bEROFS\b|Operation not permitted|\bEPERM\b(?:\s*[:,]|[^\n]*(?:open|write|mkdir|unlink|rename|chmod|connect|bind))/i;
const SANDBOX_BWRAP_FS_DENY_RE = /Read-only file system|\bEROFS\b/i;
const SANDBOX_WINDOWS_FS_DENY_RE =
    /Access is denied|拒绝访问|UnauthorizedAccessException|\bERROR_ACCESS_DENIED\b|0x80070005/i;
const SANDBOX_FS_DENY_RE =
    /Read-only file system|\bEROFS\b|Operation not permitted|\bEPERM\b(?:\s*[:,]|[^\n]*(?:open|write|mkdir|unlink|rename|chmod|connect|bind))|Access is denied|拒绝访问|UnauthorizedAccessException|\bERROR_ACCESS_DENIED\b|0x80070005/i;
const SANDBOX_NET_DENY_RE =
    /\bENETUNREACH\b|Network is unreachable|Temporary failure in name resolution|Could not resolve host|\bEAI_AGAIN\b|\bWSAEACCES\b|\bWSAENETUNREACH\b/i;

function matchesSandboxFsDeny(stderr: string, backend: SandboxBackend | undefined): boolean {
    if (backend === "seatbelt") return SANDBOX_SEATBELT_FS_DENY_RE.test(stderr);
    if (backend === "bwrap") return SANDBOX_BWRAP_FS_DENY_RE.test(stderr);
    if (backend === "windows-restricted") return SANDBOX_WINDOWS_FS_DENY_RE.test(stderr);
    return SANDBOX_FS_DENY_RE.test(stderr);
}

/**
 * Heuristic check for failures likely caused by OS sandbox write, credential,
 * or network rules. Inspects `stderr` only so normal command output written to
 * `stdout` does not trigger false bypass prompts.
 */
function isLikelySandboxDenial(
    stderr: string,
    opts?: {
        backend?: SandboxBackend;
        networkDenied?: boolean;
        readOnly?: boolean;
        isolationLevel?: SandboxIsolationLevel;
    },
): boolean {
    if (SANDBOX_WRAPPER_ERROR_RE.test(stderr)) {
        return true;
    }
    // In Windows basic non-readOnly mode, filesystem/network bounds are not enforced,
    // so generic "Access is denied" errors are unrelated to sandboxing.
    if (opts?.isolationLevel === "basic" && !opts.readOnly) {
        return false;
    }
    if (matchesSandboxFsDeny(stderr, opts?.backend)) return true;
    if (
        opts?.networkDenied &&
        opts?.isolationLevel !== "basic" &&
        SANDBOX_NET_DENY_RE.test(stderr)
    ) {
        return true;
    }
    return false;
}

/**
 * Escalate even after a POSIX group leader exits: descendants can still hold
 * output pipes open. killProcessTree falls back to the direct child when an
 * explicit argv launch did not create a separate process group.
 */
function escalateToSigkill(child: ChildProcess): void {
    if (process.platform !== "win32" && child.pid !== undefined) {
        killProcessTree(child, "SIGKILL");
        return;
    }
    if (child.exitCode === null && child.signalCode === null) killProcessTree(child, "SIGKILL");
}

/**
 * Signal a spawned command and everything it started.
 *
 * `spawn(..., { shell: true })` puts `/bin/sh` between us and the real command.
 * For a single simple command sh `exec`s itself away, so `child.kill()` would
 * land on the right process — but for anything compound (`a && b`, `a; b`,
 * `a | b`, `a & wait`) sh stays alive as the group leader and the command runs
 * as its child. Signalling only the leader leaves that grandchild running: it
 * holds the inherited stdout/stderr pipes open, so the `close` event this
 * module awaits never fires and the tool call hangs. A timed-out or aborted
 * `pnpm build && pnpm test` is the common case, not an edge one.
 *
 * `detached: true` (set at spawn) makes the child a process-group leader, so
 * the negative pid addresses the whole group, reaching grandchildren too.
 *
 * POSIX-only, and deliberately so: on Windows `detached` gives the child its
 * own console window — what `HIDDEN_WINDOWS_SPAWN` exists to prevent — and
 * negative pids are not a thing there. Windows reaches descendants through
 * `taskkill /T` instead.
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) {
        child.kill(signal);
        return;
    }
    if (process.platform === "win32") {
        // Windows has neither process groups nor negative pids, so signalling
        // the direct child leaves grandchildren (the node a `pnpm test` spawns)
        // holding the inherited stdout/stderr pipes — the `close` event this
        // module awaits would never fire. `taskkill /T` walks the tree; `/F`
        // is required because console children have no window to close.
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            env: scrubbedProcessEnv(),
            ...HIDDEN_WINDOWS_SPAWN,
        });
        killer.on("error", () => child.kill(signal));
        // A taskkill that ran but failed (access denied, protected process)
        // leaves the tree alive; the fallback only covers a spawn failure.
        killer.on("close", (code) => {
            if (code !== 0) child.kill(signal);
        });
        return;
    }
    // ESRCH just means the group is already gone — the normal race when a short
    // command finishes between the timeout firing and this call.
    try {
        process.kill(-child.pid, signal);
    } catch {
        child.kill(signal);
    }
}

function truncate(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
    // Truncate by byte (may split a multibyte char; Buffer→string restores it).
    const buf = Buffer.from(text, "utf-8").subarray(0, maxBytes);
    const kept = buf.toString("utf-8");
    const remaining = Buffer.byteLength(text, "utf-8") - maxBytes;
    return `${kept}\n… [truncated ${remaining} more bytes]`;
}

export interface ShellExecResult {
    content: TextContent[];
    details: {
        exitCode: number;
        interrupted: boolean;
        sandboxed?: boolean;
        sandboxBackend?: SandboxBackend;
        sandboxBypassed?: boolean;
        sandboxBlocked?: boolean;
        sandboxDenied?: boolean;
    };
    isError: boolean;
}

/**
 * Spawn a child process, capture stdout/stderr, SIGTERM on timeout then
 * SIGKILL 5s later.
 *
 * @param command    Executable / shell command.
 * @param spawnArgs  argv passed to spawn; null uses `{ shell: true }` on Unix
 *                   (/bin/sh); Windows callers pass argv explicitly
 *                   (e.g. `["powershell.exe", "-NoProfile", "-Command"]`).
 */
export async function runShell(
    command: string,
    spawnArgs: string[] | null,
    opts: {
        cwd: string;
        env?: NodeJS.ProcessEnv;
        timeoutMs?: number;
        signal?: AbortSignal;
        /**
         * Delay before escalating to SIGKILL after SIGTERM, in ms. Not part
         * of the public tool surface — exists so a test can shrink the
         * escalation window instead of waiting out the real 5s.
         */
        sigkillDelayMs?: number;
        sandbox?: { manager: SandboxManager; policy: SandboxPolicy };
    },
): Promise<ShellExecResult> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const sigkillDelayMs = opts.sigkillDelayMs ?? 5000;
    if (opts.signal?.aborted) throw new Error("Operation aborted");

    // Scrub provider API keys from the child env: shell runs model-generated
    // commands, so it must not inherit keys ProviderKeyStore mirrors into
    // process.env for pi's own subprocesses. Only keys we injected are removed
    // (isInjectedEnvKey); a user's own GOOGLE_API_KEY etc. stays put.
    const childEnv = Object.fromEntries(
        Object.entries(opts.env ?? process.env).filter(([k]) => !isInjectedEnvKey(k)),
    );

    const wrapped: SandboxWrapResult | undefined = opts.sandbox
        ? await opts.sandbox.manager.wrap(
              { command, args: spawnArgs, cwd: opts.cwd, env: childEnv },
              opts.sandbox.policy,
          )
        : undefined;
    try {
        if (opts.signal?.aborted) {
            throw new Error("Operation aborted");
        }
        if (wrapped?.blocked) {
            return {
                content: [
                    {
                        type: "text",
                        text: `[sandbox: ${wrapped.blockReason ?? "command blocked because OS command sandbox is required"}]`,
                    },
                ],
                details: {
                    exitCode: -1,
                    interrupted: false,
                    sandboxed: false,
                    sandboxBackend: wrapped.backend,
                    sandboxBlocked: true,
                },
                isError: true,
            };
        }
        const effectiveSpec = wrapped?.spec ?? {
            command,
            args: spawnArgs,
            cwd: opts.cwd,
            env: childEnv,
        };

        // POSIX: both branches run in their own process group so `killProcessTree`
        // can kill grandchildren spawned inside shell or sandbox wrappers.
        const child =
            effectiveSpec.args === null
                ? spawn(effectiveSpec.command, {
                      cwd: effectiveSpec.cwd,
                      shell: true,
                      env: effectiveSpec.env,
                      detached: process.platform !== "win32",
                      ...HIDDEN_WINDOWS_SPAWN,
                  })
                : spawn(effectiveSpec.command, [...effectiveSpec.args], {
                      cwd: effectiveSpec.cwd,
                      env: effectiveSpec.env,
                      detached: process.platform !== "win32",
                      ...HIDDEN_WINDOWS_SPAWN,
                  });

        let stdout = "";
        let stderr = "";
        let interrupted = false;

        // Decode as UTF-8 across chunk boundaries. `Buffer.toString()` decodes each
        // chunk in isolation, so a multibyte character split across two `data`
        // events yields U+FFFD; StringDecoder buffers the trailing partial bytes.
        // On Windows the caller injects a UTF-8 output preamble into the PowerShell
        // command (see shellTool.ts) so the child's bytes really are UTF-8; on
        // Unix bash/sh already emit UTF-8. Either way this decoder is correct.
        const outDecoder = new StringDecoder("utf8");
        const errDecoder = new StringDecoder("utf8");

        const cap = MAX_OUTPUT_BYTES * 2;
        child.stdout?.on("data", (data: Buffer) => {
            stdout += outDecoder.write(data);
            if (stdout.length > cap) stdout = stdout.slice(-cap);
        });
        child.stderr?.on("data", (data: Buffer) => {
            stderr += errDecoder.write(data);
            if (stderr.length > cap) stderr = stderr.slice(-cap);
        });

        let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
        let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;
        let forceSettle: (() => void) | null = null;
        const escalate = () => {
            escalateToSigkill(child);
            // Timeout and abort can both escalate; drop the earlier handle so the
            // stale timer is not left running past cleanup.
            if (forceSettleTimer) clearTimeout(forceSettleTimer);
            forceSettleTimer = setTimeout(() => forceSettle?.(), FORCE_SETTLE_DELAY_MS);
        };
        const timer = setTimeout(() => {
            interrupted = true;
            killProcessTree(child, "SIGTERM");
            // POSIX: SIGTERM gives the child a chance to flush; SIGKILL after 5s is
            // the hard backstop. Windows taskkill /F already forces termination;
            // retry if the direct child is still alive after the delay.
            sigkillTimer = setTimeout(escalate, sigkillDelayMs);
        }, timeoutMs);

        const onAbort = () => {
            interrupted = true;
            killProcessTree(child, "SIGTERM");
            // Same backstop as the timeout path: a child that ignores SIGTERM
            // must not hold the tool — and the parent's abort, which awaits it —
            // open forever. Clear any timer the timeout path already set so the
            // two escalations do not stack.
            if (sigkillTimer) clearTimeout(sigkillTimer);
            sigkillTimer = setTimeout(escalate, sigkillDelayMs);
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });

        let exitCode: number;
        try {
            exitCode = await new Promise<number>((resolvePromise) => {
                let settled = false;
                const settle = (code: number) => {
                    if (settled) return;
                    settled = true;
                    resolvePromise(code);
                };
                child.once("close", (code) => settle(code ?? 0));
                child.once("error", () => settle(-1));
                // `close` needs every holder of the inherited stdout/stderr pipes gone.
                // A descendant that left the process group (setsid, double-fork, a
                // detached spawn) survives the group kill and keeps them open, so it
                // never fires — and the abort awaiting this call never settles. Drop
                // the pipes and end the wait instead.
                forceSettle = () => {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    settle(-1);
                };
            });
        } finally {
            clearTimeout(timer);
            if (sigkillTimer) clearTimeout(sigkillTimer);
            if (forceSettleTimer) clearTimeout(forceSettleTimer);
            opts.signal?.removeEventListener("abort", onAbort);
        }

        // Flush any bytes the decoder buffered waiting for the rest of a multibyte
        // sequence. On a clean UTF-8 stream this returns "".
        stdout += outDecoder.end();
        stderr += errDecoder.end();

        const outStr = truncate(stdout, MAX_OUTPUT_BYTES);
        const errStr = truncate(stderr, MAX_OUTPUT_BYTES);

        const parts: string[] = [];
        if (outStr) parts.push(outStr);
        if (errStr) parts.push(`[stderr]\n${errStr}`);
        if (interrupted) parts.push(`[interrupted after ${timeoutMs}ms]`);
        const networkDenied = opts.sandbox?.policy.network === "deny";
        const readOnly = opts.sandbox?.policy.readOnly === true;
        const isolationLevel = wrapped?.isolationLevel;
        const sandboxDenied = Boolean(
            wrapped?.applied &&
                exitCode !== 0 &&
                !interrupted &&
                isLikelySandboxDenial(stderr, {
                    backend: wrapped?.backend,
                    networkDenied,
                    readOnly,
                    isolationLevel,
                }),
        );
        if (sandboxDenied && wrapped) {
            if (isolationLevel === "basic") {
                const hint = readOnly
                    ? `[sandbox: command failed under Windows read-only Low Integrity mode (${wrapped.backend}); writes to standard user directories are blocked]`
                    : `[sandbox: command failed under Windows restricted sandbox (${wrapped.backend}); restricted token and Job Object limits are active]`;
                parts.push(hint);
            } else {
                const networkClause = networkDenied ? ", outbound network," : "";
                parts.push(
                    `[sandbox: command failed under OS command sandbox (${wrapped.backend}); writes outside workspace, authorized directories, and toolchain caches${networkClause} as well as Taco credential paths, are restricted]`,
                );
            }
        }
        if (exitCode !== 0 && !interrupted) parts.push(`[exit code: ${exitCode}]`);

        return {
            content: [{ type: "text", text: parts.join("\n") || "(no output)" }],
            details: {
                exitCode,
                interrupted,
                ...(wrapped
                    ? {
                          sandboxed: wrapped.applied,
                          ...(wrapped.applied ? { sandboxBackend: wrapped.backend } : {}),
                          ...(sandboxDenied ? { sandboxDenied: true } : {}),
                      }
                    : {}),
            },
            isError: exitCode !== 0 || interrupted,
        };
    } finally {
        wrapped?.cleanup?.();
    }
}
