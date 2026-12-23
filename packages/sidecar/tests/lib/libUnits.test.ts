import { strict as assert } from "node:assert";
import { deepStrictEqual, equal, strictEqual } from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, test } from "node:test";
import { ErrorCodes } from "@taco-ai/protocol";
import { commandOnPath } from "../../src/lib/commandOnPath.ts";
import { DomainError, domainError } from "../../src/lib/domainError.ts";
import { stableJson } from "../../src/lib/stableJson.ts";
import {
    serializeVendorInstall,
    vendorPackageRoot,
    windowsNpmFallback,
} from "../../src/lib/vendorPackage.ts";

describe("commandOnPath", () => {
    describe("commandOnPath", () => {
        const tempDirs: string[] = [];

        function makeTempDir(): string {
            const dir = mkdtempSync(join(tmpdir(), "taco-cmd-on-path-"));
            tempDirs.push(dir);
            return dir;
        }

        afterEach(() => {
            while (tempDirs.length > 0) {
                const dir = tempDirs.pop();
                if (dir) rmSync(dir, { recursive: true, force: true });
            }
        });

        it("rejects empty names and names containing path separators", () => {
            const dir = makeTempDir();
            const exe = join(dir, "tool");
            writeFileSync(exe, "#!/bin/sh\n");
            chmodSync(exe, 0o755);

            equal(commandOnPath("", { PATH: dir }, "linux"), false);
            equal(commandOnPath("sub/tool", { PATH: dir }, "linux"), false);
            equal(commandOnPath("sub\\tool", { PATH: dir }, "linux"), false);
        });

        it("skips directories that match the command name", () => {
            const dir = makeTempDir();
            mkdirSync(join(dir, "officecli"), { mode: 0o755 });

            equal(commandOnPath("officecli", { PATH: dir }, "linux"), false);
        });

        it("requires executable bit on POSIX", () => {
            const dir = makeTempDir();
            const plain = join(dir, "nonexec");
            writeFileSync(plain, "#!/bin/sh\n");
            chmodSync(plain, 0o644);
            equal(commandOnPath("nonexec", { PATH: dir }, "linux"), false);

            const execFile = join(dir, "exec");
            writeFileSync(execFile, "#!/bin/sh\n");
            chmodSync(execFile, 0o755);
            equal(commandOnPath("exec", { PATH: dir }, "linux"), true);
        });

        it("honors PATHEXT and quoted Path entries on win32", () => {
            const dir = makeTempDir();
            writeFileSync(join(dir, "foo.com"), "binary");

            equal(commandOnPath("foo", { Path: `"${dir}"`, PATHEXT: ".COM;.EXE" }, "win32"), true);
            equal(commandOnPath("foo", { PATH: dir, PATHEXT: ".EXE" }, "win32"), false);
        });
    });
});

describe("domainError", () => {
    describe("DomainError", () => {
        it("carries the wired code, message and data", () => {
            class SampleError extends DomainError {}
            const error = new SampleError(ErrorCodes.NotFound, "missing", { id: "x" });
            assert.ok(error instanceof DomainError);
            assert.equal(error.rpcCode, ErrorCodes.NotFound);
            assert.equal(error.message, "missing");
            assert.deepEqual(error.data, { id: "x" });
            assert.equal(error.name, "SampleError");
        });

        it("factories pin the expected wire codes", () => {
            assert.equal(domainError.notFound("x").rpcCode, ErrorCodes.NotFound);
            assert.equal(domainError.invalidParams("x").rpcCode, ErrorCodes.InvalidParams);
            assert.equal(domainError.conflict("x").rpcCode, ErrorCodes.IdConflict);
            assert.equal(domainError.invalidState("x").rpcCode, ErrorCodes.InvalidState);
        });
    });
});

describe("stableJson", () => {
    describe("stableJson", () => {
        it("serializes objects identically regardless of key insertion order", () => {
            const a = { z: 1, a: { d: true, b: "x" } };
            const b = { a: { b: "x", d: true }, z: 1 };
            equal(stableJson(a), stableJson(b));
            equal(stableJson(a), '{"a":{"b":"x","d":true},"z":1}');
        });

        it("omits object properties whose values are undefined", () => {
            const withUndefined = { id: "s1", cwd: undefined, nested: { a: 1, b: undefined } };
            const withoutUndefined = { id: "s1", nested: { a: 1 } };
            equal(stableJson(withUndefined), stableJson(withoutUndefined));
            equal(stableJson(withUndefined), '{"id":"s1","nested":{"a":1}}');
        });

        it("preserves array element order", () => {
            equal(stableJson([{ b: 2, a: 1 }, "x"]), '[{"a":1,"b":2},"x"]');
        });
    });
});

describe("vendorPackage", () => {
    describe("vendorPackage", () => {
        test("vendorPackageRoot splits scoped and unscoped package names", () => {
            strictEqual(
                vendorPackageRoot("@openai/codex-sdk", "/tmp/vendor"),
                join("/tmp/vendor", "node_modules", "@openai", "codex-sdk"),
            );
            strictEqual(
                vendorPackageRoot("plain-pkg", "/tmp/vendor"),
                join("/tmp/vendor", "node_modules", "plain-pkg"),
            );
        });

        test("windowsNpmFallback routes .cmd through ComSpec", () => {
            deepStrictEqual(windowsNpmFallback("C:\\Windows\\System32\\cmd.exe", "npm.cmd"), {
                command: "C:\\Windows\\System32\\cmd.exe",
                argsPrefix: ["/d", "/s", "/c", "npm.cmd"],
            });
            deepStrictEqual(windowsNpmFallback("  ", "npm.cmd"), {
                command: "cmd.exe",
                argsPrefix: ["/d", "/s", "/c", "npm.cmd"],
            });
        });

        test("serializeVendorInstall coalesces identical keys and serializes distinct keys", async () => {
            const order: string[] = [];
            let releaseFirst!: () => void;
            const firstGate = new Promise<void>((resolve) => {
                releaseFirst = resolve;
            });
            let notifyStarted!: () => void;
            const firstStarted = new Promise<void>((resolve) => {
                notifyStarted = resolve;
            });

            let firstCalls = 0;
            const a1 = serializeVendorInstall("test:a", async () => {
                firstCalls++;
                order.push("a:start");
                notifyStarted();
                await firstGate;
                order.push("a:end");
                return "result-a";
            });
            const a2 = serializeVendorInstall("test:a", async () => {
                firstCalls++;
                return "should-not-run";
            });
            const b = serializeVendorInstall("test:b", async () => {
                order.push("b:start");
                order.push("b:end");
                return "result-b";
            });

            await firstStarted;
            strictEqual(firstCalls, 1);
            deepStrictEqual(order, ["a:start"]);

            releaseFirst();
            const [r1, r2, r3] = await Promise.all([a1, a2, b]);
            strictEqual(r1, "result-a");
            strictEqual(r2, "result-a");
            strictEqual(r3, "result-b");
            deepStrictEqual(order, ["a:start", "a:end", "b:start", "b:end"]);
        });
    });
});
