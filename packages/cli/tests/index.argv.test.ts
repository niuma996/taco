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
import { test } from "node:test";
import { run } from "../lib/index.ts";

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
        return { code, stderr: captured };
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
