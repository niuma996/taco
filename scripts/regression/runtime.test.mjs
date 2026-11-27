import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { currentTriple } from "../../packages/sidecar/scripts/triple.mjs";

const runner = fileURLToPath(new URL("./index.mjs", import.meta.url));

test("explicit runtime must exist; never silently rebuild or skip", () => {
    const dir = mkdtempSync(join(tmpdir(), "taco-regression-test-"));
    try {
        const result = spawnSync(process.execPath, [runner, "--runtime", dir], {
            encoding: "utf8",
            timeout: 5_000,
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /\[FAIL\] runtime files:.*manifest.json/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("unknown arguments fail rather than running a different suite", () => {
    const result = spawnSync(process.execPath, [runner, "--full"], {
        encoding: "utf8",
        timeout: 5_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unknown argument: --full/);
});

test("runtime integrity check requires the standalone bridge checksum", () => {
    const dir = mkdtempSync(join(tmpdir(), "taco-regression-bridge-"));
    try {
        mkdirSync(join(dir, "lib"), { recursive: true });
        writeFileSync(join(dir, "lib", "index.mjs"), "export {};\n");
        writeFileSync(
            join(dir, "manifest.json"),
            JSON.stringify({
                target: currentTriple(),
                daemonMode: true,
                bundleSha256: createHash("sha256").update("export {};\n").digest("hex"),
            }),
        );
        const result = spawnSync(process.execPath, [runner, "--runtime", dir], {
            encoding: "utf8",
            timeout: 5_000,
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /missing checksum: lib\/codexCommunicationBridge\.mjs/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("runtime integrity check requires split PDF engine bundles", () => {
    const dir = mkdtempSync(join(tmpdir(), "taco-regression-pdf-"));
    try {
        const nodeName =
            process.platform === "win32" ? "taco-sidecar-node.exe" : "taco-sidecar-node";
        const sha = (content) => createHash("sha256").update(content).digest("hex");
        for (const sub of [
            "bin",
            "lib/grammars",
            "lib/pdfjs/cmaps",
            "lib/pdfjs/standard_fonts",
            "agents/builtin",
            "skills/builtin",
            "extensions/builtin",
        ]) {
            mkdirSync(join(dir, sub), { recursive: true });
        }
        writeFileSync(join(dir, "lib/index.mjs"), "export {};\n");
        writeFileSync(join(dir, "lib/codexCommunicationBridge.mjs"), "export {};\n");
        writeFileSync(join(dir, "bin", nodeName), "bin");
        for (const grammar of ["tree-sitter", "tree-sitter-bash", "tree-sitter-powershell"]) {
            writeFileSync(join(dir, "lib/grammars", `${grammar}.wasm`), "wasm");
        }
        writeFileSync(
            join(dir, "manifest.json"),
            JSON.stringify({
                target: currentTriple(),
                daemonMode: true,
                bundleSha256: sha("export {};\n"),
                codexCommunicationBridgeSha256: sha("export {};\n"),
                runtimeSha256: sha("bin"),
            }),
        );
        const result = spawnSync(process.execPath, [runner, "--runtime", dir], {
            encoding: "utf8",
            timeout: 5_000,
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /\[FAIL\] runtime files:.*sidecar-pdf-read\.mjs/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
