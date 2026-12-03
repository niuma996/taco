/**
 * Shared `$TACO_HOME/vendor` prefix, package-path, npm discovery, and
 * serialized installation helpers for optional runtime packages (channel SDKs,
 * Codex SDK, Claude Agent SDK, and `@napi-rs/canvas`).
 *
 * All optional packages share one `$TACO_HOME/vendor` prefix, so installations
 * serialize through one shared `SerialChain` (preventing concurrent
 * `npm install --prefix` runs from corrupting `node_modules`) while identical
 * in-flight requests coalesce to a single promise.
 */

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { tacoHome } from "../config/tacoHome.ts";
import { SerialChain } from "../store/serial.ts";

export interface NpmInvocation {
    readonly command: string;
    readonly argsPrefix: string[];
}

export interface VendorNpmRunOptions {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeoutMs: number;
    readonly maxBuffer: number;
    readonly errorPrefix: string;
}

/** Shared install prefix for optional dependencies not bundled with the sidecar. */
export function vendorPrefix(): string {
    return join(tacoHome(), "vendor");
}

/** Package directory inside the vendor prefix, splitting scoped names safely. */
export function vendorPackageRoot(packageName: string, prefix: string = vendorPrefix()): string {
    return join(prefix, "node_modules", ...packageName.split("/"));
}

/** Node cannot `execFile` a `.cmd` shim directly; route it through ComSpec. */
export function windowsNpmFallback(
    comspec: string | undefined = process.env.ComSpec,
    npmCommand = "npm",
): NpmInvocation {
    return {
        command: comspec?.trim() || "cmd.exe",
        argsPrefix: ["/d", "/s", "/c", npmCommand],
    };
}

/**
 * Locate an executable `npm` invocation without relying on a shell.
 * Prefers running `npm-cli.js` directly with `process.execPath`, falling back
 * to `npm.cmd` via ComSpec on Windows or an executable `npm` shim on POSIX
 * (e.g. Volta / asdf).
 */
export function resolveNpm(): NpmInvocation | undefined {
    const paths = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)];
    const candidates = paths.flatMap((dir) => [
        join(dir, "node_modules/npm/bin/npm-cli.js"),
        join(dir, "../lib/node_modules/npm/bin/npm-cli.js"),
        join(dir, "../node_modules/npm/bin/npm-cli.js"),
    ]);
    for (const dir of paths) {
        const npm = join(dir, "npm");
        if (!existsSync(npm)) continue;
        try {
            const actual = realpathSync(npm);
            if (actual.endsWith("npm-cli.js")) candidates.push(actual);
        } catch {
            // Unreadable or dangling symlink — skip and try the next PATH entry.
        }
    }
    const npmCli = candidates.find(existsSync);
    if (npmCli) return { command: process.execPath, argsPrefix: [npmCli] };
    if (process.platform === "win32") {
        const npmCmd = paths.map((dir) => join(dir, "npm.cmd")).find(existsSync);
        if (npmCmd) return windowsNpmFallback(undefined, npmCmd);
    }
    const npmShim = paths.map((dir) => join(dir, "npm")).find(existsSync);
    if (!npmShim) return undefined;
    return { command: npmShim, argsPrefix: [] };
}

/** Execute `npm` with `windowsHide: true` and normalized stderr error reporting. */
export function runVendorNpm(
    command: string,
    args: string[],
    options: VendorNpmRunOptions,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        execFile(
            command,
            args,
            {
                ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
                ...(options.env !== undefined ? { env: options.env } : {}),
                windowsHide: true,
                timeout: options.timeoutMs,
                maxBuffer: options.maxBuffer,
            },
            (error, _stdout, stderr) => {
                if (error) {
                    reject(new Error(`${options.errorPrefix}: ${stderr.trim() || error.message}`));
                } else {
                    resolve();
                }
            },
        );
    });
}

const vendorInstallChain = new SerialChain();
const inflightVendorInstalls = new Map<string, Promise<unknown>>();

/**
 * Serialize installations against `$TACO_HOME/vendor` while coalescing
 * concurrent callers for the same `key` onto the in-flight promise.
 */
export function serializeVendorInstall<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const pending = inflightVendorInstalls.get(key);
    if (pending) return pending as Promise<T>;
    const next = vendorInstallChain.run(operation);
    inflightVendorInstalls.set(key, next);
    void next
        .finally(() => {
            if (inflightVendorInstalls.get(key) === next) inflightVendorInstalls.delete(key);
        })
        .catch(() => undefined);
    return next;
}
