import { build } from "esbuild";

await build({
    entryPoints: ["lib/index.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: "dist/taco.mjs",
    minify: true,
    // `taco acp` loads the bridge through a dynamic import; keeping it
    // external keeps the ACP SDK and its zod dependency out of the launcher
    // bundle. It resolves from node_modules at run time.
    external: ["@taco-ai/acp"],
});
