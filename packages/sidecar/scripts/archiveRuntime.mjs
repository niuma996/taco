#!/usr/bin/env node
/**
 * archiveRuntime.mjs — packs buildRuntime runtime dir into packages/sidecar/dist/archives/taco-sidecar-<version>-<triple>.tar.gz (macOS/Linux) or .zip (Windows).
 * Uses system tar (macOS BSD / Linux GNU); on Windows uses `tar -a -cf` for real zip since windows-2022 runner lacks GNU zip (no choco install needed; local override taco-archive-tool=zip supported).
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(__dirname, "..");
const distDir = join(pkgDir, "dist", "runtime");
const archivesDir = join(pkgDir, "dist", "archives");

const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version;

if (!existsSync(distDir)) {
    console.error("[archiveRuntime] no dist/runtime directory; run buildRuntime first");
    process.exit(1);
}

const triples = readdirSync(distDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

if (triples.length === 0) {
    console.error(`[archiveRuntime] no runtime subdirectories under ${distDir}`);
    process.exit(1);
}

mkdirSync(archivesDir, { recursive: true });

for (const triple of triples) {
    const archiveName = `taco-sidecar-${version}-${triple}`;
    if (triple.endsWith("darwin") || triple.endsWith("linux-gnu")) {
        const out = join(archivesDir, `${archiveName}.tar.gz`);
        // 父目录设到 distDir 内,避免归档路径含绝对前缀
        execSync(`tar -C "${distDir}" -czf "${out}" "${triple}"`, { stdio: "inherit" });
        console.log(`[archiveRuntime] ${out}`);
    } else if (triple.endsWith("msvc")) {
        const out = join(archivesDir, `${archiveName}.zip`);
        // Git for Windows ships a tar.exe that supports `tar -a -cf` to
        // emit a real zip archive; this lets the windows-2022 CI runner
        // archive without a choco install. The archive *contents* (zip
        // format) are unchanged for downstream consumers.
        execSync(`tar -a -C "${distDir}" -cf "${out}" "${triple}"`, { stdio: "inherit" });
        console.log(`[archiveRuntime] ${out}`);
    }
}
