/**
 * Argv parsing in `run()`.
 *
 * The CLI used to scan argv by hand, so a typo (`--aply`) was silently
 * ignored and the command ran as if the flag were absent. `node:util`
 * `parseArgs` in strict mode turns that into a parse failure — the point of
 * these tests is that the failure surfaces as exit code 1 plus usage on
 * stderr, and that no command is dispatched.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../lib/index.ts";

const CLI_ENTRY = fileURLToPath(new URL("../lib/index.ts", import.meta.url));

/**
 * Drop Node's own process warnings (the runner's `--experimental-transform-types`
 * notice), which flush asynchronously through stderr.
 */
function stripNodeWarnings(stderr: string): string {
    return stderr
        .split("\n")
        .filter(
            (line) =>
                !/^\(node:\d+\) [A-Za-z]*Warning: /.test(line) &&
                !/^\(Use `node --trace-warnings/.test(line),
        )
        .join("\n");
}

/** Run `run()` with stderr captured; stdout is left alone. */
async function runCapturingStderr(argv: string[]): Promise<{ code: number; stderr: string }> {
    const original = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array) => {
        captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
    }) as unknown as typeof process.stderr.write;
    try {
        const code = await run(argv);
        return { code, stderr: stripNodeWarnings(captured) };
    } finally {
        process.stderr.write = original;
    }
}

test("an unknown option is a parse failure, not a silent no-op", async () => {
    const { code, stderr } = await runCapturingStderr(["node", "taco", "--aply"]);
    assert.equal(code, 1);
    assert.match(stderr, /--aply/);
    assert.match(stderr, /Usage:/);
});

test("an unknown option on a real subcommand does not dispatch it", async () => {
    // `start` would spawn a daemon; the parse failure must happen first.
    const { code, stderr } = await runCapturingStderr(["node", "taco", "start", "--aply"]);
    assert.equal(code, 1);
    assert.match(stderr, /--aply/);
    assert.match(stderr, /Usage:/);
});

test("--apply is rejected on a subcommand other than upgrade", async () => {
    const { code, stderr } = await runCapturingStderr(["node", "taco", "status", "--apply"]);
    assert.equal(code, 1);
    assert.match(stderr, /--apply/);
    assert.match(stderr, /Usage:/);
});

test("help prints usage and succeeds", async () => {
    const { code, stderr } = await runCapturingStderr(["node", "taco", "help"]);
    assert.equal(code, 0);
    assert.equal(stderr, "");
});

test("protocol schema prints valid contract JSON to stdout", () => {
    // Spawn a child process so node --test's own stdout IPC framing cannot interleave.
    const captured = execFileSync(
        process.execPath,
        ["--import", "tsx", CLI_ENTRY, "protocol", "schema"],
        { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed = JSON.parse(captured) as {
        protocolVersion: { major: number; minor: number };
        rpc: Record<string, unknown>;
        push: Record<string, unknown>;
    };
    assert.equal(typeof parsed.protocolVersion.major, "number");
    assert.equal(typeof parsed.protocolVersion.minor, "number");
    assert.ok(Object.keys(parsed.rpc).length > 0);
    assert.ok(Object.keys(parsed.push).length > 0);
});

test("protocol schema --output writes contract JSON to disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taco-cli-schema-"));
    try {
        const out = join(dir, "nested", "schema.json");
        const { code, stderr } = await runCapturingStderr([
            "node",
            "taco",
            "protocol",
            "schema",
            "--output",
            out,
        ]);
        assert.equal(code, 0);
        assert.equal(stderr, "");
        const parsed = JSON.parse(readFileSync(out, "utf8")) as {
            protocolVersion: { major: number; minor: number };
            rpc: Record<string, unknown>;
            push: Record<string, unknown>;
        };
        assert.equal(typeof parsed.protocolVersion.major, "number");
        assert.equal(typeof parsed.protocolVersion.minor, "number");
        assert.ok(Object.keys(parsed.rpc).length > 0);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("protocol rejects unknown subcommands, extra args, empty --output, and --output outside protocol", async () => {
    const unknown = await runCapturingStderr(["node", "taco", "protocol", "unknown"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown protocol subcommand/);
    assert.match(unknown.stderr, /Usage:/);

    const extra = await runCapturingStderr(["node", "taco", "protocol", "schema", "extra"]);
    assert.equal(extra.code, 1);
    assert.match(extra.stderr, /unexpected argument/);
    assert.match(extra.stderr, /Usage:/);

    const emptyOut = await runCapturingStderr([
        "node",
        "taco",
        "protocol",
        "schema",
        "--output",
        "",
    ]);
    assert.equal(emptyOut.code, 1);
    assert.match(emptyOut.stderr, /non-empty file path/);
    assert.match(emptyOut.stderr, /Usage:/);

    const wrongCmd = await runCapturingStderr(["node", "taco", "status", "--output", "out.json"]);
    assert.equal(wrongCmd.code, 1);
    assert.match(wrongCmd.stderr, /--output is only valid/);
    assert.match(wrongCmd.stderr, /Usage:/);
});
