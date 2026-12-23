#!/usr/bin/env node
/**
 * taco CLI CJS shim spawning ESM dispatcher (CJS lets npm bin bootstrap ESM without --loader).
 * Resolution: TACO_CLI_ENTRY → ../lib/index.ts via local tsx loader (repo dev, no tsx/cli.mjs re-fork, edits need no rebuild) → ../dist/taco.mjs esbuild bundle (published package, plain Node).
 */

const path = require("node:path");
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");

const DIST_ENTRY = path.join(__dirname, "..", "dist", "taco.mjs");
const SRC_ENTRY = path.join(__dirname, "..", "lib", "index.ts");

function locateTsxLoader() {
    // Walk up from this file looking for `tsx/dist/loader.mjs`. Handles pnpm's
    // nested node_modules as well as global installs. Used on the repo-dev
    // path, where tsx is a devDependency.
    let dir = __dirname;
    for (let i = 0; i < 8; i++) {
        const candidate = path.join(dir, "node_modules", "tsx", "dist", "loader.mjs");
        if (existsSync(candidate)) return candidate;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

function resolveEntry() {
    if (process.env.TACO_CLI_ENTRY) return [process.env.TACO_CLI_ENTRY];
    // Prefer TypeScript source in a checkout so `pnpm tauri:dev` picks up
    // launcher edits without a CLI rebuild. `tsx/dist/cli.mjs` re-forks
    // node (and flashes a console on Windows); `--import` the loader
    // instead so this process is the one that runs lib/index.ts.
    const tsx = locateTsxLoader();
    if (tsx && existsSync(SRC_ENTRY)) {
        const { pathToFileURL } = require("node:url");
        return ["--import", pathToFileURL(tsx).href, SRC_ENTRY];
    }
    if (existsSync(DIST_ENTRY)) return [DIST_ENTRY];
    throw new Error(
        "Could not find the taco CLI entry point.\n" +
            `  Expected the built bundle at ${DIST_ENTRY}.\n` +
            "  In a source checkout, run `pnpm install` so tsx can run the TypeScript source " +
            "(or `pnpm --filter @taco-ai/cli build` for the published bundle).",
    );
}

const child = spawn(process.execPath, [...resolveEntry(), ...process.argv.slice(2)], {
    stdio: "inherit",
    // Windows: this shim is itself a console node.exe. Hide the inner
    // process so a GUI parent (debug TACO.exe with CREATE_NO_WINDOW) does
    // not flash a second console. Ignored on POSIX.
    windowsHide: true,
});

const forwardSignal = (signal) => {
    if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
    }
};
process.on("SIGINT", forwardSignal);
process.on("SIGTERM", forwardSignal);

child.on("exit", (code, sig) => {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    process.exitCode = code ?? (sig === "SIGKILL" ? 137 : 1);
});
