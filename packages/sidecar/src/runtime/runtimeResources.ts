/**
 * Runtime resource / version / extension root resolution — works for bundled and
 * source (tsx) builds. `import.meta.dirname` relative paths break after bundling,
 * so the three "roots" are resolved centrally here.
 * ⚠ MUST live exactly one level below src/ (src/runtime/).
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tacoHome } from "../config/tacoHome.ts";

// esbuild `--define:__TACO_SIDECAR_VERSION__` injects this global at bundle time.
// Use `typeof` to narrow, not `declare const`: declare would lie to emit and
// ReferenceError on a bare reference if missing; typeof guard safely falls
// back in source form where the identifier is absent.
declare const __TACO_SIDECAR_VERSION__: unknown;

/**
 * Sidecar resource root (parent of agents/ and skills/).
 * Priority: TACO_SIDECAR_RESOURCES env > import.meta.dirname one level up.
 * Desktop release explicitly sets the env to the Tauri resource dir;
 * source/bundle default to the layout convention.
 */
export function resourceRoot(): string {
    if (process.env.TACO_SIDECAR_RESOURCES) return process.env.TACO_SIDECAR_RESOURCES;
    return join(import.meta.dirname, "..");
}

const BUNDLED_EXTENSION_PREFIX = "extensions/builtin/";

/** Resolve bundled skill paths in a portable runtime or a source checkout. */
export function extensionSkillPath(dir: string): string {
    if (
        !process.env.TACO_SIDECAR_RESOURCES &&
        import.meta.url.endsWith(".ts") &&
        dir.startsWith(BUNDLED_EXTENSION_PREFIX)
    ) {
        const pkg = dirname(
            fileURLToPath(import.meta.resolve("@taco-ai/builtin-extensions/package.json")),
        );
        return resolve(pkg, "src", dir.slice(BUNDLED_EXTENSION_PREFIX.length));
    }
    return resolve(resourceRoot(), dir);
}

/**
 * Sidecar version, authoritatively `packages/sidecar/package.json`.
 * Bundles inline it via esbuild --define, so the `typeof` branch returns before
 * ever reaching the read below — dist ships no package.json, and that read must
 * stay unreachable there. Source form has no such identifier and reads
 * package.json, which keeps `taco/<version>` honest while running under tsx.
 */
export function sidecarVersion(): string {
    if (typeof __TACO_SIDECAR_VERSION__ === "string") return __TACO_SIDECAR_VERSION__;
    return readPackageVersion();
}

let packageVersion: string | undefined;

function readPackageVersion(): string {
    if (packageVersion !== undefined) return packageVersion;
    try {
        const pkgPath = join(import.meta.dirname, "..", "..", "package.json");
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        packageVersion = typeof pkg.version === "string" ? pkg.version : UNKNOWN_VERSION;
    } catch {
        packageVersion = UNKNOWN_VERSION;
    }
    return packageVersion;
}

const UNKNOWN_VERSION = "0.0.0-unknown";

/**
 * backgroundThinkingLevel — 'minimal' for reasoning models (else undefined) on background one-shot calls: pi otherwise sends thinking:{type:'disabled'} which MiniMax M3.1 rejects (400 requires adaptive thinking); minimal keeps budget bounded above maxTokens.
 */
export function backgroundThinkingLevel(model: { reasoning?: boolean }): "minimal" | undefined {
    return model.reasoning ? "minimal" : undefined;
}

/**
 * extensionRequireRoot — createRequire resolution root for npm extensions ($TACO_HOME/extensions default, TACO_EXTENSION_ROOT override).
 * Distinct from TACO_EXTENSIONS_DIR (scan root for directory-form extensions) though both default to $TACO_HOME/extensions.
 */
export function extensionRequireRoot(): string {
    if (process.env.TACO_EXTENSION_ROOT) return process.env.TACO_EXTENSION_ROOT;
    return join(tacoHome(), "extensions");
}
