#!/usr/bin/env node
/**
 * stripDmgVolumeIcon.mjs — drop the custom volume icon from a built .dmg.
 *
 * Tauri's bundle_dmg.sh copies icons/icon.icns to .VolumeIcon.icns at the
 * volume root and exposes no switch to skip it. That file is the full-bleed
 * app artwork (opaque corners, so macOS 26 does not shrink the Dock icon into
 * a tray); Finder draws volume icons unmasked, so the mounted image shows a
 * hard white square and the file itself sits in the install window.
 *
 * The image is rewritten here: read-write, drop the file and the volume's
 * custom-icon attribute, then back to compressed read-only. Run it before the
 * .dmg is signed.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

function run(command, args) {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error) {
        throw new Error(`${command} failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
        // Throw instead of exiting so the enclosing finally blocks can detach
        // the mounted image and remove the temp directory.
        throw new Error(`${command} failed (status ${result.status})`);
    }
}

function detachVolume(mountDir) {
    // Spotlight (mds/mdworker) can briefly hold a freshly modified volume open
    // on CI runners; fall back to -force if a clean detach fails.
    const clean = spawnSync("hdiutil", ["detach", mountDir], { stdio: "inherit" });
    if (!clean.error && clean.status === 0) return;
    run("hdiutil", ["detach", "-force", mountDir]);
}

function main() {
    const target = process.argv[2];
    const dmgPath = target ? resolve(target) : "";
    if (!dmgPath || !existsSync(dmgPath)) {
        console.error("[stripDmgVolumeIcon] usage: node stripDmgVolumeIcon.mjs <path-to-dmg>");
        process.exitCode = 1;
        return;
    }

    const workDir = mkdtempSync(join(tmpdir(), "taco-dmg-"));
    const mountDir = join(workDir, "mount");
    const writable = join(workDir, "writable.dmg");
    const rebuilt = join(workDir, "rebuilt.dmg");
    const stagedTarget = join(dirname(dmgPath), `.strip-dmg-${process.pid}.tmp`);

    try {
        run("hdiutil", ["convert", dmgPath, "-format", "UDRW", "-o", writable]);
        mkdirSync(mountDir);
        run("hdiutil", ["attach", "-nobrowse", "-mountpoint", mountDir, writable]);
        let primaryError;
        try {
            rmSync(join(mountDir, ".VolumeIcon.icns"), { force: true });
            // The bundle script marks the volume as carrying a custom icon;
            // clearing that attribute is what makes Finder fall back.
            run("SetFile", ["-a", "c", mountDir]);
        } catch (error) {
            primaryError = error;
            throw error;
        } finally {
            try {
                detachVolume(mountDir);
            } catch (detachError) {
                if (primaryError) {
                    console.error(
                        `[stripDmgVolumeIcon] detach failed during cleanup: ${detachError instanceof Error ? detachError.message : String(detachError)}`,
                    );
                } else {
                    throw detachError;
                }
            }
        }
        run("hdiutil", [
            "convert",
            writable,
            "-format",
            "UDZO",
            "-imagekey",
            "zlib-level=9",
            "-o",
            rebuilt,
        ]);
        // Stage in the destination directory first so renameSync is atomic on
        // the same filesystem and never leaves a half-written dmg on failure.
        copyFileSync(rebuilt, stagedTarget);
        renameSync(stagedTarget, dmgPath);
        console.log(`[stripDmgVolumeIcon] Removed volume icon from ${dmgPath}`);
    } finally {
        rmSync(stagedTarget, { force: true });
        rmSync(workDir, { recursive: true, force: true });
    }
}

try {
    main();
} catch (error) {
    console.error(`[stripDmgVolumeIcon] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
}
