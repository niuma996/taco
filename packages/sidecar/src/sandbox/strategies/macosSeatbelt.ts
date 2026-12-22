import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { scrubbedProcessEnv } from "../../runtime/models/providerKeyStore.ts";
import { isPathUnderRoot, isSafeSandboxPath } from "../paths.ts";
import type { SandboxPolicy, SandboxStrategy, SpawnSpec } from "../types.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PROBE_TIMEOUT_MS = 3_000;

export function escapeSbplString(value: string): string {
    if (!isSafeSandboxPath(value)) {
        throw new Error("sandbox path contains unsupported control characters");
    }
    return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function uniqueSafePaths(paths: readonly string[]): string[] {
    return [...new Set(paths.filter(isSafeSandboxPath))];
}

/**
 * Build a Seatbelt profile that denies writes outside `writableRoots` and
 * denies credential reads/writes at the end (last matching rule wins).
 */
export function buildSeatbeltProfile(policy: SandboxPolicy): string {
    const lines: string[] = [
        "(version 1)",
        "(allow default)",
        "(deny file-write*)",
        "(allow file-write*",
        '    (literal "/dev/null")',
        '    (literal "/dev/zero")',
        '    (literal "/dev/random")',
        '    (literal "/dev/urandom")',
        '    (literal "/dev/tty")',
        '    (literal "/dev/dtracehelper"))',
        '(allow file-write-data (regex #"^/dev/fd/"))',
    ];

    if (!policy.readOnly) {
        const writable = uniqueSafePaths(policy.writableRoots);
        if (writable.length > 0) {
            const entries = writable.map((root) => `    (subpath "${escapeSbplString(root)}")`);
            lines.push("(allow file-write*", ...entries);
            lines[lines.length - 1] += ")";
        }

        // Lock read-only subtrees (e.g. `$TACO_HOME`, build hooks, `.git/hooks`) when an ancestor
        // is writable, then re-allow explicit writable descendants (e.g. `$TACO_HOME/skills`).
        const readOnlyDirs = uniqueSafePaths(policy.readOnlyDirs ?? []);
        if (readOnlyDirs.length > 0) {
            const roEntries = readOnlyDirs.map((dir) => `    (subpath "${escapeSbplString(dir)}")`);
            lines.push("(deny file-write*", ...roEntries);
            lines[lines.length - 1] += ")";

            const reAllowed = writable
                .filter((root) =>
                    readOnlyDirs.some((roDir) => isPathUnderRoot(root, roDir) && root !== roDir),
                )
                .sort((a, b) => a.length - b.length);
            if (reAllowed.length > 0) {
                const allowEntries = reAllowed.map(
                    (root) => `    (subpath "${escapeSbplString(root)}")`,
                );
                lines.push("(allow file-write*", ...allowEntries);
                lines[lines.length - 1] += ")";
            }
        }
    }

    if (policy.network === "deny") {
        lines.push("(deny network*)");
    }

    // Block writes to host credential dirs even when an ancestor (e.g. $HOME) is writable,
    // while leaving read access intact unless also listed in `denyReadDirs`.
    const denyWriteDirs = uniqueSafePaths(policy.denyWriteDirs ?? []);
    if (denyWriteDirs.length > 0) {
        const entries = denyWriteDirs.map((dir) => `    (subpath "${escapeSbplString(dir)}")`);
        lines.push("(deny file-write*", ...entries);
        lines[lines.length - 1] += ")";
    }

    // File-level write denials (e.g. `~/.cargo/config.toml`, shell rc files) keep reads intact.
    const denyWriteFiles = uniqueSafePaths(policy.denyWriteFiles ?? []);
    if (denyWriteFiles.length > 0) {
        const entries = denyWriteFiles.map((file) => `    (literal "${escapeSbplString(file)}")`);
        lines.push("(deny file-write*", ...entries);
        lines[lines.length - 1] += ")";
    }

    // `file-read-data` blocks reading bytes and listing dirs while keeping `lstat` on parents usable.
    const denyFiles = uniqueSafePaths(policy.denyReadFiles);
    if (denyFiles.length > 0) {
        const entries = denyFiles.map((file) => `    (literal "${escapeSbplString(file)}")`);
        lines.push("(deny file-read-data file-write*", ...entries);
        lines[lines.length - 1] += ")";
    }

    const denyDirs = uniqueSafePaths(policy.denyReadDirs);
    if (denyDirs.length > 0) {
        const entries = denyDirs.map((dir) => `    (subpath "${escapeSbplString(dir)}")`);
        lines.push("(deny file-read-data file-write*", ...entries);
        lines[lines.length - 1] += ")";
    }

    return lines.join("\n");
}

function defaultProbe(binaryPath: string): () => Promise<{ ok: boolean; detail?: string }> {
    return async () => {
        if (!existsSync(binaryPath)) {
            return { ok: false, detail: `${binaryPath} not found` };
        }
        try {
            await execFileAsync(binaryPath, ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
                timeout: PROBE_TIMEOUT_MS,
                env: scrubbedProcessEnv(),
            });
            return { ok: true };
        } catch (error) {
            const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
            return { ok: false, detail };
        }
    };
}

export function createMacOsSeatbeltStrategy(deps?: {
    binaryPath?: string;
    runProbe?: () => Promise<{ ok: boolean; detail?: string }>;
}): SandboxStrategy {
    const binaryPath = deps?.binaryPath ?? DEFAULT_SANDBOX_EXEC;
    const runProbe = deps?.runProbe ?? defaultProbe(binaryPath);
    return {
        id: "seatbelt",
        async probe() {
            const result = await runProbe();
            if (result.ok) return { backend: "seatbelt", available: true, isolationLevel: "full" };
            return {
                backend: "seatbelt",
                available: false,
                reason: "seatbelt_unavailable",
                ...(result.detail ? { detail: result.detail } : {}),
            };
        },
        async wrap(spec: SpawnSpec, policy: SandboxPolicy) {
            const profile = buildSeatbeltProfile(policy);
            const inner =
                spec.args === null ? ["/bin/sh", "-c", spec.command] : [spec.command, ...spec.args];
            return {
                applied: true,
                backend: "seatbelt",
                isolationLevel: "full",
                spec: {
                    command: binaryPath,
                    args: ["-p", profile, ...inner],
                    cwd: spec.cwd,
                    env: spec.env,
                },
            };
        },
    };
}
