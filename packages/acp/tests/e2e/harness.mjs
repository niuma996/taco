/**
 * Shared harness for the ACP end-to-end flows.
 *
 * Each flow drives a real daemon, a real `taco acp` bridge or a real
 * external ACP agent process, and a real model. Nothing is mocked, so a flow
 * needs a model endpoint: point TACO_E2E_MODEL_BASE_URL at an
 * Anthropic-compatible endpoint and the flow runs against it.
 *
 * Without that variable the flows exit 0 having done nothing, matching the
 * convention of the other credential-gated checks in this repo.
 */
import { spawn } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Repository root — the flows spawn the CLI and the sidecar from it. */
export const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
export const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "bin", "taco.cjs");

export const MODEL_BASE_URL = process.env.TACO_E2E_MODEL_BASE_URL;
export const MODEL_ID = process.env.TACO_E2E_MODEL_ID ?? "claude-sonnet-4-5";
export const MODEL_API_KEY = process.env.TACO_E2E_MODEL_API_KEY ?? "e2e-local-endpoint";

/** Whether a model endpoint was configured. The flows skip without one. */
export function hasModelEndpoint() {
    return typeof MODEL_BASE_URL === "string" && MODEL_BASE_URL.length > 0;
}

/**
 * A global config whose only provider points at the configured endpoint.
 *
 * The built-in anthropic provider has a fixed base URL, so a custom provider
 * is what lets a flow target any Anthropic-compatible endpoint.
 */
function modelConfig() {
    return {
        defaultProvider: "custom:e2e",
        defaultModel: MODEL_ID,
        apiKeys: { "custom:e2e": MODEL_API_KEY },
        customProviders: [
            {
                id: "custom:e2e",
                name: "E2E",
                api: "anthropic",
                baseUrl: MODEL_BASE_URL,
                models: [{ id: MODEL_ID, reasoning: false, maxTokens: 4096 }],
            },
        ],
    };
}

/** A temporary TACO_HOME, workspace and runtime dir for one flow. */
export function createSandbox(prefix) {
    const home = mkdtempSync(join(tmpdir(), `taco-${prefix}-home-`));
    const runtime = mkdtempSync(join(tmpdir(), `taco-${prefix}-run-`));
    const workspace = mkdtempSync(join(tmpdir(), `taco-${prefix}-ws-`));
    mkdirSync(join(home, "agents"), { recursive: true });
    writeFileSync(join(home, "taco.json"), JSON.stringify(modelConfig(), null, 2));
    return {
        home,
        runtime,
        workspace,
        cleanup() {
            for (const dir of [home, runtime, workspace]) {
                rmSync(dir, { recursive: true, force: true });
            }
        },
    };
}

/** Env for a child process that must use the sandbox, not the real home. */
export function sandboxEnv(sandbox) {
    return {
        ...process.env,
        TACO_HOME: sandbox.home,
        TACO_RUNTIME_DIR: sandbox.runtime,
        TACO_SIDECAR_DEV: "1",
    };
}

/** Start the daemon in the background and report its NDJSON socket path. */
export async function startDaemon(sandbox) {
    const child = spawn(process.execPath, [CLI_ENTRY, "start"], {
        cwd: REPO_ROOT,
        env: sandboxEnv(sandbox),
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
    });
    const socketPath = await new Promise((resolvePath, reject) => {
        const deadline = Date.now() + 60_000;
        const poll = setInterval(() => {
            const line = stdout.trim().split("\n").at(-1);
            if (line && line.length > 0) {
                clearInterval(poll);
                resolvePath(line.trim());
                return;
            }
            if (Date.now() > deadline) {
                clearInterval(poll);
                reject(new Error(`the daemon did not report a socket path:\n${stderr}`));
            }
        }, 100);
    });
    return { child, socketPath, stderrTail: () => stderr };
}

/** Gracefully ask the sandboxed daemon to shut down; best-effort with a 5s bound. */
export function stopDaemon(sandbox) {
    return new Promise((resolveStop) => {
        const child = spawn(process.execPath, [CLI_ENTRY, "stop"], {
            cwd: REPO_ROOT,
            env: sandboxEnv(sandbox),
            stdio: "ignore",
        });
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolveStop();
        }, 5_000);
        const done = () => {
            clearTimeout(timer);
            resolveStop();
        };
        child.once("exit", done);
        child.once("error", done);
    });
}

/** A JSON-RPC client over the daemon's NDJSON socket. */
export function connectDaemon(socketPath) {
    return new Promise((resolveConnect, reject) => {
        const socket = connect(socketPath);
        const pending = new Map();
        const pushes = [];
        let nextId = 1;

        createInterface({ input: socket }).on("line", (line) => {
            let frame;
            try {
                frame = JSON.parse(line);
            } catch {
                return;
            }
            if (frame.id !== undefined && pending.has(frame.id)) {
                const entry = pending.get(frame.id);
                pending.delete(frame.id);
                if (frame.error) entry.reject(new Error(JSON.stringify(frame.error)));
                else entry.resolve(frame.result);
                return;
            }
            if (frame.method) pushes.push(frame);
        });

        function send(method, params) {
            const id = nextId++;
            const promise = new Promise((resolveCall, rejectCall) =>
                pending.set(id, { resolve: resolveCall, reject: rejectCall }),
            );
            socket.write(
                `${JSON.stringify({ jsonrpc: "2.0", id, commandId: `e2e-${id}`, method, params })}\n`,
            );
            return promise;
        }

        socket.once("connect", () => resolveConnect({ socket, send, pushes }));
        socket.once("error", reject);
    });
}

/** Every session file under the sandbox's sessions root, recursively. */
export function sessionFiles(sandbox) {
    const root = join(sandbox.home, "sessions");
    const files = [];
    const walk = (dir) => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith(".jsonl")) files.push(full);
        }
    };
    walk(root);
    return files;
}

/** The text of one session file. */
export function readSession(file) {
    return readFileSync(file, "utf8");
}

/** Collects pass/fail lines and reports whether every check passed. */
export function createReporter(label) {
    let failed = 0;
    return {
        check(name, condition, detail = "") {
            const ok = Boolean(condition);
            if (!ok) failed++;
            process.stderr.write(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` :: ${detail}`}\n`);
            return ok;
        },
        finish() {
            process.stderr.write(`[${label}] ${failed === 0 ? "PASSED" : `FAILED (${failed})`}\n`);
            return failed === 0 ? 0 : 1;
        },
    };
}
