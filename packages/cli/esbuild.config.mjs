import { build } from "esbuild";

await build({
    entryPoints: ["lib/index.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: "dist/taco.mjs",
    minify: true,
    // `taco acp` and `taco protocol schema` load these packages dynamically;
    // keeping them external keeps the ACP SDK (zod) and typebox out of the
    // launcher bundle. They resolve from node_modules at run time.
    external: ["@taco-ai/acp", "@taco-ai/protocol"],
});
