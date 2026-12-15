#!/usr/bin/env node
/**
 * pack-smoke.mjs — consumer install + entry-point smoke test.
 * Builds the published library and sidecar packages, packs each into a tarball, installs them
 * into a fresh consumer dir, and asserts the public surface still resolves.
 * Catches breakage that escapes workspace-relative tests: bad `files`
 * whitelist, missing build artifact, stale `workspace:*`, broken `exports`.
 * Run from repo root. Exits 0 on success, 1 on first failure.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentTriple } from "../packages/sidecar/scripts/triple.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

/** Run a command, streaming output. Throws on non-zero exit. */
function run(cmd, args, opts = {}) {
    const label = `[${opts.label ?? cmd}] ${[cmd, ...args].join(" ")}`;
    console.log(label);
    const result = spawnSync(cmd, args, {
        cwd: opts.cwd ?? REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        env: { ...process.env, ...(opts.env ?? {}) },
        timeout: opts.timeout,
    });
    if (opts.capture && result.stdout) process.stdout.write(result.stdout);
    if (!opts.silent && result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) {
        throw new Error(`${label} exited ${result.status}`, { cause: result.error });
    }
    return result;
}

/** Capture combined stdout+stderr. Throws on non-zero. */
function capture(cmd, args, opts = {}) {
    const result = spawnSync(cmd, args, {
        cwd: opts.cwd ?? REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        env: { ...process.env, ...(opts.env ?? {}) },
    });
    return {
        status: result.status ?? 0,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
    };
}

/** Pull the tarball path pnpm pack prints in its last block. */
function parsePackOutput(stdout) {
    // pnpm pack prints a "Tarball Details" block ending with the absolute path.
    const matches = [...stdout.matchAll(/Tarball Details\n([^\n]+)/g)];
    const last = matches[matches.length - 1];
    if (!last) throw new Error("could not parse pnpm pack output:\n" + stdout);
    return last[1].trim();
}

const pkgDefs = [
    { filter: "@taco-ai/protocol", label: "protocol" },
    { filter: "@taco-ai/extension-api", label: "extension-api" },
    { filter: "@taco-ai/shared", label: "shared" },
    { filter: "@taco-ai/acp", label: "acp" },
    { filter: "@taco-ai/sidecar", label: "sidecar" },
];

async function main() {
    const tmp = mkdtempSync(join(tmpdir(), "taco-pack-smoke-"));
    const pkgsDir = join(tmp, "pkgs");
    const consumerDir = join(tmp, "consumer");
    mkdirSync(pkgsDir, { recursive: true });
    mkdirSync(consumerDir, { recursive: true });

    console.log(`[STEP] tmp dir: ${tmp}`);
    try {
        // 1. Build — use the existing scripts so we exercise the same path
        //    that release-sidecar.yml's `publish` job exercises.
        console.log("[STEP] build protocol");
        run("pnpm", ["protocol:build"], { label: "pnpm protocol:build" });
        console.log("[STEP] build shared");
        run("pnpm", ["shared:build"], { label: "pnpm shared:build" });
        console.log("[STEP] build acp");
        run("pnpm", ["acp:build"], { label: "pnpm acp:build" });
        run("pnpm", ["extension-api:build"], { label: "pnpm extension-api:build" });
        console.log("[STEP] build sidecar bundle");
        run("pnpm", ["--filter", "@taco-ai/sidecar", "build"], {
            label: "pnpm --filter @taco-ai/sidecar build",
        });

        // 2. Pack each into <tmp>/pkgs/. pnpm pack rewrites `workspace:*` to
        //    the actual version — verified empirically — so the shared tarball
        //    resolves @taco-ai/protocol when npm installs it below.
        const tarballs = {};
        for (const { filter, label } of pkgDefs) {
            console.log(`[STEP] pack ${label}`);
            const result = capture(
                "pnpm",
                ["--filter", filter, "pack", "--pack-destination", pkgsDir],
                {
                    cwd: REPO_ROOT,
                },
            );
            if (result.status !== 0) {
                process.stderr.write(result.stderr);
                throw new Error(`pnpm pack ${filter} failed`);
            }
            const tgz = parsePackOutput(result.stdout);
            if (!existsSync(tgz)) throw new Error(`pnpm pack did not produce ${tgz}`);
            tarballs[label] = tgz;
            console.log(`  -> ${tgz}`);
        }

        // 3. Init consumer. npm (not pnpm) — exercises the real consumer
        //    install path. Install in dependency order so shared's transitive
        //    `@taco-ai/protocol` resolves to the local protocol tarball.
        console.log("[STEP] init consumer");
        run("npm", ["init", "-y"], { cwd: consumerDir, label: "npm init" });

        console.log("[STEP] npm install protocol tarball");
        run("npm", ["install", "--no-fund", "--no-audit", tarballs.protocol], {
            cwd: consumerDir,
            label: "npm install protocol",
        });
        run("npm", ["install", "--no-fund", "--no-audit", tarballs["extension-api"]], {
            cwd: consumerDir,
        });
        console.log("[STEP] npm install shared tarball");
        run("npm", ["install", "--no-fund", "--no-audit", tarballs.shared], {
            cwd: consumerDir,
            label: "npm install shared",
        });
        console.log("[STEP] npm install acp tarball");
        run("npm", ["install", "--no-fund", "--no-audit", tarballs.acp], {
            cwd: consumerDir,
            label: "npm install acp",
        });
        console.log("[STEP] npm install sidecar tarball (skip script on install)");
        run("npm", ["install", "--no-fund", "--no-audit", "--ignore-scripts", tarballs.sidecar], {
            cwd: consumerDir,
            label: "npm install sidecar",
        });

        // 4. Assertions — each step fails loudly with a single-line reason
        //    so CI logs stay diagnosable.
        await assertProtocolLoads(consumerDir);
        await assertSharedNodeExports(consumerDir);
        await assertSharedSpawnExports(consumerDir);
        await assertAcpExports(consumerDir);
        assertSidecarShimInstalled(consumerDir);
        await assertSidecarBinShimErrorsCleanlyOnLinux(consumerDir);
        await assertTypescriptConsumerCompiles(consumerDir);
        assertExternalExtensionLoads(consumerDir, pkgsDir);

        console.log("\n[OK] pack-smoke");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

async function assertProtocolLoads(consumerDir) {
    console.log("[CHECK] protocol: import @taco-ai/protocol");
    const result = await captureNodeEval(
        `import('@taco-ai/protocol').then(m => {` +
            ` if (typeof m.SIDECAR_PROTOCOL_VERSION !== 'object') throw new Error('SIDECAR_PROTOCOL_VERSION missing');` +
            ` if (typeof m.isCompatibleSidecarProtocol !== 'function') throw new Error('isCompatibleSidecarProtocol missing');` +
            ` if (!m.isCompatibleSidecarProtocol({major:m.SIDECAR_PROTOCOL_VERSION.major, minor:m.SIDECAR_PROTOCOL_VERSION.minor + 1})) throw new Error('compat false on minor bump');` +
            "}).catch(e => { console.error(e.message); process.exit(1); })",
        consumerDir,
    );
    if (result.status !== 0)
        throw new Error(`protocol import failed: ${result.stderr || result.stdout}`);
}

async function assertSharedNodeExports(consumerDir) {
    console.log("[CHECK] shared/node: TacoClient class");
    const result = await captureNodeEval(
        `import('@taco-ai/shared/node').then(m => {` +
            ` if (typeof m.TacoClient !== 'function') throw new Error('TacoClient export missing or not a class');` +
            "}).catch(e => { console.error(e.message); process.exit(1); })",
        consumerDir,
    );
    if (result.status !== 0)
        throw new Error(`shared/node import failed: ${result.stderr || result.stdout}`);
}

async function assertSharedSpawnExports(consumerDir) {
    console.log("[CHECK] shared/spawn: createDefaultSidecarSpawn");
    const result = await captureNodeEval(
        `import('@taco-ai/shared/spawn').then(m => {` +
            ` if (typeof m.createDefaultSidecarSpawn !== 'function') throw new Error('createDefaultSidecarSpawn missing');` +
            "}).catch(e => { console.error(e.message); process.exit(1); })",
        consumerDir,
    );
    if (result.status !== 0)
        throw new Error(`shared/spawn import failed: ${result.stderr || result.stdout}`);
}

async function assertAcpExports(consumerDir) {
    console.log("[CHECK] acp: runAcpAgent export + ACP SDK dependency");
    const result = await captureNodeEval(
        `import('@taco-ai/acp').then(async (m) => {` +
            ` if (typeof m.runAcpAgent !== 'function') throw new Error('runAcpAgent missing');` +
            ` await import('@agentclientprotocol/sdk');` +
            "}).catch(e => { console.error(e.message); process.exit(1); })",
        consumerDir,
    );
    if (result.status !== 0)
        throw new Error(`acp import failed: ${result.stderr || result.stdout}`);
}

function assertSidecarShimInstalled(consumerDir) {
    console.log("[CHECK] sidecar: shim + bin + files");
    const pkgPath = join(consumerDir, "node_modules", "@taco-ai", "sidecar", "package.json");
    if (!existsSync(pkgPath)) throw new Error(`${pkgPath} not installed`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const binPath = pkg.bin?.["taco-sidecar"];
    if (!binPath?.endsWith("taco-sidecar.cjs")) {
        throw new Error(`sidecar bin missing or wrong path: ${JSON.stringify(pkg.bin)}`);
    }
    if (!Array.isArray(pkg.files) || !pkg.files.includes("bin") || !pkg.files.includes("lib")) {
        throw new Error(`sidecar files whitelist unexpected: ${JSON.stringify(pkg.files)}`);
    }
    const shimFullPath = join(consumerDir, "node_modules", "@taco-ai", "sidecar", binPath);
    if (!existsSync(shimFullPath)) throw new Error(`shim missing on disk: ${shimFullPath}`);
    const bundlePath = join(
        consumerDir,
        "node_modules",
        "@taco-ai",
        "sidecar",
        "lib",
        "sidecar.mjs",
    );
    if (!existsSync(bundlePath)) throw new Error(`esbuild bundle missing: ${bundlePath}`);
    for (const chunk of ["sidecar-pdf-read.mjs", "sidecar-pdf-edit.mjs"]) {
        const chunkPath = join(dirname(bundlePath), chunk);
        if (!existsSync(chunkPath) || statSync(chunkPath).size === 0) {
            throw new Error(`PDF bundle missing or empty: ${chunkPath}`);
        }
    }
    const bridgePath = join(dirname(bundlePath), "codexCommunicationBridge.mjs");
    if (!existsSync(bridgePath)) throw new Error(`Codex bridge missing: ${bridgePath}`);
    const env = { ...process.env };
    delete env.TACO_CODEX_BRIDGE_SOCKET;
    delete env.TACO_CODEX_BRIDGE_TOKEN;
    const bridge = spawnSync(process.execPath, [bridgePath], {
        cwd: consumerDir,
        env,
        encoding: "utf8",
        timeout: 5_000,
    });
    if (bridge.status !== 2 || !bridge.stderr.includes("missing Codex bridge environment")) {
        throw new Error(`Codex bridge failed to load: ${bridge.stderr || bridge.stdout}`);
    }
}

async function assertSidecarBinShimErrorsCleanlyOnLinux(consumerDir) {
    console.log("[CHECK] sidecar: bin shim behaves on missing platform");
    // The shim's missing-platform branch only fires when no matching
    // @taco-ai/sidecar-<platform> optional dep is installed. The release
    // matrix publishes darwin-* and win32-* tarballs but NOT linux-*,
    // so the CI ubuntu runner always hits this branch. macOS / Windows
    // devs running pack-smoke locally have their native platform tarball
    // installed by pnpm, so the shim runs the real binary and this
    // assertion would always fail there. Skip on non-linux platforms.
    if (process.platform !== "linux") {
        console.log(
            `  [SKIP] non-linux platform (${process.platform}) - missing-platform case not assumed`,
        );
        return;
    }
    const shim = join(consumerDir, "node_modules", ".bin", "taco-sidecar");
    const result = capture("node", [shim, "--help"], { cwd: consumerDir });
    // Expected: exit 1 + stderr matches "no platform-specific binary found".
    // This is the documented behavior when the matching @taco-ai/sidecar-<platform>
    // optional dep isn't installed (the normal case on Linux CI since we don't
    // build the sidecar-linux-* tarball here). A failure of the shim itself
    // (different stderr, different exit code) is a real regression.
    const matches = result.stderr.includes("no platform-specific binary found");
    if (result.status === 1 && matches) {
        console.log("  [SKIP] no platform tarball installed — shim correctly errors");
        return;
    }
    throw new Error(
        `sidecar bin shim unexpected behavior: status=${result.status} matches=${matches}\n` +
            `--- stderr ---\n${result.stderr}`,
    );
}

function assertExternalExtensionLoads(consumerDir, pkgsDir) {
    console.log("[CHECK] external extension compiles, installs, and activates in packaged sidecar");
    const example = join(consumerDir, "extension-minimal");
    cpSync(join(REPO_ROOT, "examples", "extension-minimal"), example, {
        recursive: true,
        filter: (path) =>
            !["node_modules", "dist"].includes(basename(path)) && !path.endsWith(".tgz"),
    });
    const name = JSON.parse(readFileSync(join(example, "package.json"), "utf8")).name;
    const tsc = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    run(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: example });
    run("npm", ["pack", "--pack-destination", example], { cwd: example });
    const archive = readdirSync(example).find((file) => file.endsWith(".tgz"));
    assert.ok(archive, "missing example tarball");
    run("npm", ["install", "--no-fund", "--no-audit", join(example, archive)], {
        cwd: consumerDir,
    });
    installHostRuntime(consumerDir, pkgsDir);
    const smoke = join(consumerDir, "extension-smoke.mjs");
    cpSync(join(SCRIPT_DIR, "pack-smoke-extension.mjs"), smoke);
    run(process.execPath, [smoke, name], {
        cwd: consumerDir,
        capture: true,
        timeout: 30_000,
    });
}

function installHostRuntime(consumerDir, pkgsDir) {
    run("pnpm", ["--filter", "@taco-ai/sidecar", "package:runtime"], { timeout: 120_000 });
    const staging = join(pkgsDir, "platform");
    const sidecar = join(REPO_ROOT, "packages", "sidecar");
    const { version } = JSON.parse(readFileSync(join(sidecar, "package.json"), "utf8"));
    run(process.execPath, [
        join(sidecar, "scripts", "stagePlatformPackages.mjs"),
        "--version",
        version,
        "--target",
        currentTriple(),
        "--out-dir",
        staging,
    ]);
    const staged = join(staging, `sidecar-${process.platform}-${process.arch}`);
    const result = run("npm", ["pack", "--json", "--pack-destination", pkgsDir], { cwd: staged });
    const [{ filename }] = JSON.parse(result.stdout);
    run(
        "npm",
        ["install", "--no-fund", "--no-audit", "--ignore-scripts", join(pkgsDir, filename)],
        { cwd: consumerDir },
    );
}

async function assertTypescriptConsumerCompiles(consumerDir) {
    console.log("[CHECK] TS consumer compiles against installed tarballs");
    const consumerTs = join(consumerDir, "consumer.ts");
    writeFileSync(
        consumerTs,
        [
            `import { SIDECAR_PROTOCOL_VERSION, type AgentMessage, type ThinkingLevel } from "@taco-ai/protocol";`,
            `import type { TacoClient } from "@taco-ai/shared/node";`,
            `import type { ExtensionApi, ExtensionToolCandidate, SessionRunEndEvent, TacoTool, TagSpec } from "@taco-ai/extension-api";`,
            `import { Type } from "typebox";`,
            `import type { SidecarSpawn } from "@taco-ai/shared/spawn";`,
            `const _msg: AgentMessage = { role: "user", content: "x", timestamp: 0 };`,
            `const _lvl: ThinkingLevel = "high";`,
            "const _v: typeof SIDECAR_PROTOCOL_VERSION = SIDECAR_PROTOCOL_VERSION;",
            "const _c: TacoClient | null = null;",
            "const _s: SidecarSpawn | null = null;",
            "export function register(api: ExtensionApi) {",
            `  const tool: TacoTool = { name: "localContext", label: "Local context", description: "Return the workspace ID", parameters: Type.Object({}), async execute(_id, _params, _update, ctx) {`,
            "    // @ts-expect-error The internal self-RPC dispatcher is outside the author contract.",
            "    void ctx.call;",
            `    return { content: [{ type: "text", text: ctx.workspace }], details: null };`,
            "  } };",
            `  const candidate: ExtensionToolCandidate = { name: tool.name, summary: tool.description, loading: "deferred", load: async () => tool };`,
            `  const tag: TagSpec = { name: "local_context", scope: "user-context", compression: { kind: "drop" }, tuiVisibility: "hidden", parser: { kind: "xml-balanced" }, description: "Local context" };`,
            "  api.registerToolCandidate(candidate);",
            "  api.registerTag(tag);",
            "  api.registerSessionActivator(() => ({ runEndHooks: [(event: SessionRunEndEvent) => { void event.config; }] }));",
            "}",
        ].join("\n"),
    );

    // Use the repo's installed tsc — resolve via REPO_ROOT instead of relying
    // on npm hoisting in the consumer dir.
    const tscBin = join(REPO_ROOT, "node_modules", ".bin", "tsc");
    if (!existsSync(tscBin)) throw new Error(`tsc not found at ${tscBin}`);
    const result = capture(
        tscBin,
        [
            consumerTs,
            "--noEmit",
            "--moduleResolution",
            "nodenext",
            "--module",
            "nodenext",
            "--target",
            "es2022",
            "--skipLibCheck",
            "--strict",
        ],
        { cwd: consumerDir },
    );
    if (result.status !== 0) {
        throw new Error(
            `consumer.ts failed to compile:\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
        );
    }
}

function captureNodeEval(code, cwd) {
    return new Promise((resolve) => {
        // Spawn node directly via `process.execPath` so the shell never
        // touches the JS payload — the previous `shell: true` form made
        // /bin/sh interpret parentheses in the code as subshell syntax and
        // the eval failed with "Syntax error: '(' unexpected" on Linux /
        // macOS. On Windows, spawning the node executable by absolute path
        // also sidesteps shell-vs-PATH resolution that motivated the prior
        // form.
        const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            encoding: "utf8",
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("exit", (status) => resolve({ status, stdout, stderr }));
        child.on("error", (err) => resolve({ status: 1, stdout, stderr: String(err) }));
    });
}

main().catch((err) => {
    console.error(`\n[FAIL] pack-smoke: ${err.message}`);
    process.exit(1);
});
