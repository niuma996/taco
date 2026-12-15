/**
 * Process lifecycle for one ACP subagent run: spawn the external command
 * with a scrubbed environment, collect a bounded stderr tail for error
 * messages, and kill the whole tree on teardown. Mirrors the shell tool's
 * process-group semantics (posix `detached` + negative pid, Windows
 * `taskkill /T`) so a child the agent spawned cannot outlive the run.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { scrubbedProcessEnv } from "../../models/providerKeyStore.ts";

const STDERR_TAIL_BYTES = 8192;

/** Parse an npm/cmd-shim `.cmd` wrapper on Windows so Node can spawn it without a shell. */
function resolveWindowsShim(shim: string): string | undefined {
    let content: string;
    try {
        content = readFileSync(shim, "utf8");
    } catch {
        return undefined;
    }
    let target: string | undefined;
    for (const match of content.matchAll(/"%(?:dp0%|~dp0)\\?([^"]+)"/gi)) target = match[1];
    if (target === undefined) return undefined;
    const resolved = resolve(dirname(shim), target.split("\\").join("/"));
    return existsSync(resolved) && /\.(exe|js|mjs|cjs)$/i.test(resolved) ? resolved : undefined;
}

function resolveWindowsLaunch(
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
): { command: string; args: readonly string[] } {
    const launchResolved = (target: string) =>
        /\.(js|mjs|cjs)$/i.test(target)
            ? { command: process.execPath, args: [target, ...args] }
            : { command: target, args };

    if (/[\\/]/.test(command)) {
        if (/\.cmd$/i.test(command) && existsSync(command)) {
            const target = resolveWindowsShim(command);
            if (target !== undefined) return launchResolved(target);
        }
        return { command, args };
    }
    const rawPath = env.PATH ?? env.Path ?? "";
    const dirs = rawPath
        .split(";")
        .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
    const hasExt = /\.[a-z0-9]+$/i.test(command);
    const names = hasExt ? [command] : [`${command}.exe`, `${command}.cmd`];
    for (const name of names) {
        for (const dir of dirs) {
            const candidate = join(dir, name);
            if (!existsSync(candidate)) continue;
            if (!/\.cmd$/i.test(candidate)) return { command: candidate, args };
            const target = resolveWindowsShim(candidate);
            if (target !== undefined) return launchResolved(target);
        }
    }
    return { command, args };
}

export interface SpawnedAcpProcess {
    readonly child: ChildProcess;
    /** Best-effort tail of everything the process wrote to stderr. */
    readonly stderrTail: () => string;
    /** First async spawn error (e.g. ENOENT, EACCES, EINVAL), if one fired. */
    readonly spawnError?: () => Error | undefined;
    /** Subscribe to async spawn errors; fires immediately if one already occurred. */
    readonly onSpawnError?: (handler: (error: Error) => void) => () => void;
}

export function spawnAcpProcess(spec: {
    command: string;
    args: readonly string[];
    env?: Record<string, string>;
    cwd: string;
}): SpawnedAcpProcess {
    // TACO_ACP_SUBAGENT=1 is stamped after spec.env so a spawned ACP agent
    // (or `taco acp`) cannot loop back into the parent daemon as a depth-0
    // main session.
    const env = { ...scrubbedProcessEnv(), ...spec.env, TACO_ACP_SUBAGENT: "1" };
    const launch =
        process.platform === "win32"
            ? resolveWindowsLaunch(spec.command, spec.args, env)
            : { command: spec.command, args: spec.args };
    const child = spawn(launch.command, [...launch.args], {
        cwd: spec.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
    });
    let tail = "";
    let firstError: Error | undefined;
    const errorListeners = new Set<(error: Error) => void>();
    // Always attach error listeners on the child and its stdio pipes: Node emits
    // ENOENT / EACCES / EINVAL / EPIPE asynchronously, and an unhandled 'error'
    // event would crash the entire shared sidecar daemon.
    child.on("error", (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        if (firstError === undefined) firstError = error;
        for (const listener of errorListeners) listener(error);
    });
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer) => {
        tail = (tail + chunk.toString("utf-8")).slice(-STDERR_TAIL_BYTES);
    });
    return {
        child,
        stderrTail: () => tail,
        spawnError: () => firstError,
        onSpawnError: (handler) => {
            if (firstError !== undefined) {
                handler(firstError);
                return () => {};
            }
            errorListeners.add(handler);
            return () => {
                errorListeners.delete(handler);
            };
        },
    };
}

/**
 * Signal the process and everything it started. The stdio stream has no
 * half-close guarantee from an arbitrary agent, so teardown never waits for
 * the process to exit on its own.
 */
export function killAcpProcessTree(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.pid === undefined) {
        child.kill("SIGKILL");
        return;
    }
    if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            env: scrubbedProcessEnv(),
            windowsHide: true,
        });
        killer.unref();
        return;
    }
    try {
        // The child was spawned detached, so it leads its own process group.
        process.kill(-child.pid, "SIGKILL");
    } catch {
        child.kill("SIGKILL");
    }
}
