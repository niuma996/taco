#!/usr/bin/env node
/**
 * prepareCiInstall.mjs — strips optionalDependencies @taco-ai/sidecar-<platform> from packages/sidecar/package.json on CI runner before install (packages unpublished until release so absent from lockfile, which breaks --frozen-lockfile; strips them to keep other deps lockfile-honest; runner ephemeral checkout only).
 */

import { readFileSync, writeFileSync } from "node:fs";

const MANIFEST = "packages/sidecar/package.json";
const PLATFORM_PREFIX = "@taco-ai/sidecar-";

const pkg = JSON.parse(readFileSync(MANIFEST, "utf8"));
const stripped = [];

for (const name of Object.keys(pkg.optionalDependencies ?? {})) {
    if (name.startsWith(PLATFORM_PREFIX)) {
        delete pkg.optionalDependencies[name];
        stripped.push(name);
    }
}

if (stripped.length > 0) {
    writeFileSync(MANIFEST, `${JSON.stringify(pkg, null, 2)}\n`);
}

console.log(
    stripped.length > 0
        ? `[prepareCiInstall] stripped ${stripped.length}: ${stripped.join(", ")}`
        : "[prepareCiInstall] nothing to strip",
);
