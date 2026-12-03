import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
    serializeVendorInstall,
    vendorPackageRoot,
    windowsNpmFallback,
} from "../../src/lib/vendorPackage.ts";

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
