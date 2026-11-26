import { fileURLToPath } from "node:url";
import { buildCodexBridge } from "./scripts/buildCodexBridge.mjs";
import { buildSidecarBundles } from "./scripts/buildSidecarBundles.mjs";
import { copyPdfJsAssets } from "./scripts/copyPdfJsAssets.mjs";
import { copyShellParserAssets } from "./scripts/copyShellParserAssets.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
await buildSidecarBundles(`${root}lib`);
buildCodexBridge("lib");
copyShellParserAssets("lib");
copyPdfJsAssets("lib");
