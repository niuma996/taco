#!/usr/bin/env node

/**
 * Copy PDF.js cmaps and standard_fonts beside sidecar bundle: PDF.js looks them up by URL at runtime (unbundled desktop release ships lib/ without node_modules); without them CJK text decodes silently empty.
 */

import { cpSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * Copy the PDF.js resources into `libDir/pdfjs`.
 *
 * The destination is cleared first so a removed resource does not linger.
 */
export function copyPdfJsAssets(libDir) {
    const require = createRequire(import.meta.url);
    const destination = join(libDir, "pdfjs");
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(destination, { recursive: true });

    const base = join(require.resolve("pdfjs-dist/package.json"), "..");
    for (const dir of ["cmaps", "standard_fonts"]) {
        cpSync(join(base, dir), join(destination, dir), { recursive: true });
    }
    cpSync(join(base, "LICENSE"), join(destination, "LICENSE.pdfjs-dist"));
}
