import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Metafile } from "esbuild";
import { build } from "esbuild";
// @ts-expect-error Build helpers are JavaScript modules.
import { buildCodexBridge } from "../../scripts/buildCodexBridge.mjs";
// @ts-expect-error Build helpers are JavaScript modules.
import { buildSidecarBundles } from "../../scripts/buildSidecarBundles.mjs";
// @ts-expect-error Build helpers are JavaScript modules.
import { copyPdfJsAssets } from "../../scripts/copyPdfJsAssets.mjs";
// @ts-expect-error Build helpers are JavaScript modules.
import { copyShellParserAssets } from "../../scripts/copyShellParserAssets.mjs";
import { buildTextPdf } from "../tools/pdfFixtures.ts";

describe("codexBridgeBundle", { concurrency: true }, () => {
    test("npm build emits the standalone Codex bridge", () => {
        const root = fileURLToPath(new URL("../../", import.meta.url));
        const built = spawnSync(process.execPath, ["esbuild.config.mjs"], {
            cwd: root,
            encoding: "utf8",
            timeout: 30_000,
        });
        assert.equal(built.status, 0, built.stderr || built.stdout);
        assert.ok(
            existsSync(new URL("../../lib/codexCommunicationBridge.mjs", import.meta.url)),
            "Codex bridge must ship alongside sidecar.mjs",
        );
    });

    test("bundled host launches its sibling bridge without node_modules", async () => {
        const dir = mkdtempSync(join(tmpdir(), "taco-codex-bundle-"));
        const lib = join(dir, "lib");
        try {
            buildCodexBridge(lib);
            const hostPath = join(lib, "host.mjs");
            await build({
                entryPoints: [
                    fileURLToPath(
                        new URL(
                            "../../src/runtime/subagent/codex/codexCommunication.ts",
                            import.meta.url,
                        ),
                    ),
                ],
                outfile: hostPath,
                bundle: true,
                platform: "node",
                format: "esm",
                target: "node22",
                banner: {
                    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
                },
                logLevel: "silent",
            });
            const { createCodexCommunicationBridge } = (await import(
                pathToFileURL(hostPath).href
            )) as typeof import("../../src/runtime/subagent/codex/codexCommunication.ts");
            const bridge = await createCodexCommunicationBridge({
                allowedNames: ["listAgentSessions"],
                list: async () => ["bundled-child"],
                chat: async () => {
                    throw new Error("not granted");
                },
            });
            const client = new Client({ name: "bundled-bridge-test", version: "1" });
            try {
                await client.connect(
                    new StdioClientTransport({ ...bridge.mcpServer, cwd: dir, stderr: "pipe" }),
                );
                assert.deepEqual(
                    (await client.listTools()).tools.map((tool) => tool.name),
                    ["listAgentSessions"],
                );
                assert.deepEqual(
                    (await client.callTool({ name: "listAgentSessions", arguments: {} })).content,
                    [{ type: "text", text: '["bundled-child"]' }],
                );
            } finally {
                await client.close();
                await bridge.close();
            }
            assert.equal(existsSync(join(dir, "node_modules")), false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("optionalChannelSdks", { concurrency: true }, () => {
    test("bundled channel factory loads without optional SDKs and reports missing SDKs on create", async () => {
        const dir = mkdtempSync(join(tmpdir(), "taco-optional-channel-sdks-"));
        try {
            await build({
                entryPoints: [
                    fileURLToPath(new URL("../../src/channels/channelFactory.ts", import.meta.url)),
                ],
                outfile: join(dir, "factory.mjs"),
                bundle: true,
                format: "esm",
                platform: "node",
                target: "node22",
                minify: true,
                external: ["@wechatbot/wechatbot", "@wecom/aibot-node-sdk"],
                logLevel: "silent",
            });
            const runner = join(dir, "smoke.mjs");
            writeFileSync(
                runner,
                `import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelFactory, WechatSdkMissingError, WecomSdkMissingError } from "./factory.mjs";
const factory = new ChannelFactory({ broker: {}, resolveRoute: () => undefined });
assert.ok(await factory.create("mock"));
for (const [name, ErrorType, sdk] of [
    ["wechat", WechatSdkMissingError, "@wechatbot/wechatbot"],
    ["wecom", WecomSdkMissingError, "@wecom/aibot-node-sdk"],
]) {
    await assert.rejects(factory.create(name), (error) => {
        assert.ok(error instanceof ErrorType);
        assert.equal(error.cause.code, "ERR_MODULE_NOT_FOUND");
        assert.ok(error.cause.message.includes(sdk));
        return true;
    });
}
// Installing into the user prefix must recover in the same process, including
// a previous failed import; installing in the app directory is not required.
for (const [name, sdk, exports] of [
    ["wechat", "@wechatbot/wechatbot", "export class WeChatBot {}"],
    ["wecom", "@wecom/aibot-node-sdk", "export class WSClient {}"],
]) {
    const dir = join(process.env.TACO_HOME, "vendor", "node_modules", sdk);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: sdk, type: "module", exports: "./index.js" }));
    writeFileSync(join(dir, "index.js"), exports);
    const channel = await factory.create(name);
    assert.equal(channel.manifest.name, name);
}
`,
            );
            const child = spawnSync(process.execPath, [runner], {
                cwd: dir,
                encoding: "utf8",
                timeout: 10_000,
                env: { ...process.env, TACO_HOME: join(dir, "home") },
            });
            assert.equal(child.status, 0, child.stderr || child.stdout);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("pdfBundles", { concurrency: true }, () => {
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
            const mainOutput = Object.values((outputs.metafile as Metafile).outputs).find(
                (output) => output.entryPoint?.endsWith("src/index.ts"),
            );
            assert.ok(mainOutput);
            for (const chunk of ["sidecar-pdf-read.mjs", "sidecar-pdf-edit.mjs"]) {
                const imports = mainOutput.imports.filter((entry) => entry.path === `./${chunk}`);
                assert.ok(imports.length > 0, `missing ${chunk}`);
                assert.ok(
                    imports.every((entry) => entry.kind === "dynamic-import" && entry.external),
                );
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("shellParserAssets", { concurrency: true }, () => {
    test("bundled shell parser loads both grammars without a node_modules directory", async () => {
        const dir = mkdtempSync(join(tmpdir(), "taco-shell-parser-"));
        try {
            const outfile = join(dir, "lib", "parser.mjs");
            await build({
                entryPoints: [
                    fileURLToPath(new URL("../../src/permissions/shellParser.ts", import.meta.url)),
                ],
                outfile,
                bundle: true,
                format: "esm",
                platform: "node",
                target: "node22",
                logLevel: "silent",
            });
            copyShellParserAssets(join(dir, "lib"));
            for (const asset of [
                "tree-sitter.wasm",
                "tree-sitter-bash.wasm",
                "tree-sitter-powershell.wasm",
                "LICENSE.bash",
                "LICENSE.powershell",
                "LICENSE.web-tree-sitter",
            ]) {
                assert.ok(readFileSync(join(dir, "lib", "grammars", asset)).length > 0);
            }
            const runner = join(dir, "smoke.mjs");
            writeFileSync(
                runner,
                `import { parseShellCommand } from ${JSON.stringify(pathToFileURL(outfile).href)};\nfor (const language of ['bash', 'powershell']) { const result = parseShellCommand('cd "a b" && git diff', language); if (!result.complete || result.nodes.length !== 2) throw new Error(JSON.stringify(result)); }`,
            );
            const child = spawnSync(process.execPath, [runner], { cwd: dir, encoding: "utf8" });
            assert.equal(child.status, 0, child.stderr || child.stdout);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("bundled PDF reader finds its font resources without a node_modules directory", async () => {
        const dir = mkdtempSync(join(tmpdir(), "taco-pdfjs-"));
        try {
            const outfile = join(dir, "lib", "pdf.mjs");
            await build({
                entryPoints: [
                    fileURLToPath(new URL("../../src/tools/pdfRead.ts", import.meta.url)),
                ],
                outfile,
                bundle: true,
                format: "esm",
                platform: "node",
                target: "node22",
                logLevel: "silent",
            });
            copyPdfJsAssets(join(dir, "lib"));
            for (const resource of ["cmaps", "standard_fonts"]) {
                assert.ok(readdirSync(join(dir, "lib", "pdfjs", resource)).length > 0);
            }
            // Text extraction only proves the opener still reads the document.
            // The asset-dir check below is what fails if lookup uses resourceRoot().
            const pdfPath = join(dir, "sample.pdf");
            writeFileSync(pdfPath, buildTextPdf(["bundled pdf text"]));
            // The runner resolves no node_modules: the resources must come from
            // the copy beside the bundle.
            const runner = join(dir, "smoke.mjs");
            const assetDir = join(dir, "lib", "pdfjs");
            writeFileSync(
                runner,
                `import { extractPdfText, pdfJsAssetDir } from ${JSON.stringify(pathToFileURL(outfile).href)};\nimport { readFileSync, realpathSync } from "node:fs";\nconst got = pdfJsAssetDir();\nconst expected = ${JSON.stringify(assetDir)};\nconst norm = (p) => realpathSync(p);\nif (!got || norm(got) !== norm(expected)) throw new Error("asset dir " + got + " !== " + expected);\nconst bytes = new Uint8Array(readFileSync(${JSON.stringify(pdfPath)}));\nconst result = await extractPdfText(bytes);\nif (!result || !result.text.includes("bundled pdf text")) throw new Error("text not extracted: " + JSON.stringify(result));\nconsole.log("ok");`,
            );
            // Release sets this to the parent of lib/ (the skills root). Pointing
            // it at lib/ would hide a lookup that uses that root and misses pdfjs/.
            const child = spawnSync(process.execPath, [runner], {
                cwd: dir,
                encoding: "utf8",
                env: { ...process.env, TACO_SIDECAR_RESOURCES: dir },
            });
            assert.equal(child.status, 0, child.stderr || child.stdout);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("desktop bundle ships the whole sidecar lib directory, grammars included", () => {
        const conf = JSON.parse(
            readFileSync(
                new URL(
                    "../../../../clients/taco-desktop/src-tauri/tauri.conf.json",
                    import.meta.url,
                ),
                "utf8",
            ),
        ) as { bundle: { resources: Record<string, string> } };
        // Mapping only lib/index.mjs drops lib/grammars/, and the shell parser then
        // fails closed on every command in the installed app.
        assert.equal(conf.bundle.resources["generated/sidecar/lib"], "sidecar/lib");
    });
});
