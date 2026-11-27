import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

const EXTERNAL = [
    "@wechatbot/wechatbot",
    "@wecom/aibot-node-sdk",
    "@anthropic-ai/claude-agent-sdk",
    "@napi-rs/canvas",
];

const PDF_ENTRIES = [
    { input: join(PACKAGE_ROOT, "src/tools/pdfReadEngine.ts"), output: "sidecar-pdf-read.mjs" },
    {
        input: fileURLToPath(import.meta.resolve("@taco-ai/builtin-extensions/pdf-edit/engine")),
        output: "sidecar-pdf-edit.mjs",
    },
];

export async function buildSidecarBundles(libDir = join(PACKAGE_ROOT, "lib"), options = {}) {
    const main = join(libDir, options.mainName ?? "sidecar.mjs");
    const common = {
        bundle: true,
        platform: "node",
        target: "node22",
        format: "esm",
        minify: true,
        // Provider SDKs use constructor.name for their default User-Agent.
        keepNames: true,
        logLevel: "warning",
        external: EXTERNAL,
        define: options.define,
        banner: options.banner,
    };
    const [pdfRead, pdfEdit] = PDF_ENTRIES.map(({ output }) => join(libDir, output));
    const { metafile } = await build({
        ...common,
        entryPoints: [join(PACKAGE_ROOT, "src/index.ts")],
        outfile: main,
        metafile: true,
        plugins: [splitPdfEngines()],
    });
    await Promise.all(
        PDF_ENTRIES.map(({ input, output }) =>
            build({
                ...common,
                entryPoints: [input],
                outfile: join(libDir, output),
            }),
        ),
    );
    return { main, pdfRead, pdfEdit, metafile };
}

function splitPdfEngines() {
    const bySource = new Map(PDF_ENTRIES.map(({ input, output }) => [input, output]));
    return {
        name: "split-pdf-engines",
        setup(build) {
            build.onResolve({ filter: /^\.\/.+\.ts$/ }, (args) => {
                const output = bySource.get(resolve(args.resolveDir, args.path));
                if (!output) return;
                if (args.kind !== "dynamic-import") {
                    return { errors: [{ text: `${args.path} must be loaded via import()` }] };
                }
                // Both source imports become paths relative to the flattened main bundle.
                return { path: `./${output}`, external: true };
            });
        },
    };
}
