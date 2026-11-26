/**
 * PDF engines stay out of the main sidecar entry.
 *
 * Reading and editing are separate bundles: opening the process or listing
 * tools must not parse either engine, and reading a text PDF must not parse
 * the editing engine.
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Metafile } from "esbuild";
// @ts-expect-error Build helpers are JavaScript modules.
import { buildSidecarBundles } from "../../scripts/buildSidecarBundles.mjs";
import { buildTextPdf } from "../tools/pdfFixtures.ts";

test("sidecar bundles split PDF reading from PDF editing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "taco-pdf-bundles-"));
    try {
        const outputs = await buildSidecarBundles(join(dir, "lib"));
        const main = readFileSync(outputs.main, "utf8");
        const reader = readFileSync(outputs.pdfRead, "utf8");
        const editor = readFileSync(outputs.pdfEdit, "utf8");
        assert.equal(main.includes("WorkerMessageHandler"), false);
        assert.equal(main.includes("PDFDocument.load"), false);
        assert.match(main, /sidecar-pdf-read\.mjs/);
        assert.match(main, /sidecar-pdf-edit\.mjs/);
        assert.equal(reader.includes("WorkerMessageHandler"), true);
        assert.equal(reader.includes("PDFDocument.load"), false);
        assert.equal(editor.includes("PDFDocument.load"), true);
        assert.equal(editor.includes("WorkerMessageHandler"), false);
        // The editor entry must expose the operations used by the tool factories,
        // not just contain pdf-lib. Run from a clean directory with no node_modules.
        const input = join(dir, "input.pdf");
        writeFileSync(input, buildTextPdf(["one page"]));
        const run = spawnSync(
            process.execPath,
            [
                "--input-type=module",
                "--eval",
                `import { readFileSync } from "node:fs";
             import { mergePdfs, splitPdf, fillPdf, readFormFields } from ${JSON.stringify(pathToFileURL(outputs.pdfEdit).href)};
             for (const operation of [mergePdfs, splitPdf, fillPdf, readFormFields]) {
                 if (typeof operation !== "function") throw new Error("missing PDF operation");
             }
             const bytes = readFileSync(${JSON.stringify(input)});
             const result = await mergePdfs([bytes, bytes]);
             if (!result.ok || result.value.pageCount !== 2) throw new Error("merge failed");`,
            ],
            { cwd: dir, encoding: "utf8", timeout: 10_000 },
        );
        assert.equal(run.status, 0, run.error?.message ?? run.stderr);
        const mainOutput = Object.values((outputs.metafile as Metafile).outputs).find((output) =>
            output.entryPoint?.endsWith("src/index.ts"),
        );
        assert.ok(mainOutput);
        for (const chunk of ["sidecar-pdf-read.mjs", "sidecar-pdf-edit.mjs"]) {
            const imports = mainOutput.imports.filter((entry) => entry.path === `./${chunk}`);
            assert.ok(imports.length > 0, `missing ${chunk}`);
            assert.ok(imports.every((entry) => entry.kind === "dynamic-import" && entry.external));
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
