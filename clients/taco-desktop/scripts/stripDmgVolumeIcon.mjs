#!/usr/bin/env node
/**
 * stripDmgVolumeIcon.mjs — remove custom volume icon from a built .dmg before signing.
 * Tauri's bundle_dmg.sh writes icons/icon.icns to .VolumeIcon.icns; Finder draws that full-bleed opaque art unmasked (white square on volume and window).
 * Re-encodes read-write, deletes the file and volume custom-icon attribute, then restores compressed read-only.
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

function stripVolumeIcon(mountDir) {
    let primaryError;
    try {
        rmSync(join(mountDir, ".VolumeIcon.icns"), { force: true });
        // The bundle script marks the volume as carrying a custom icon;
        // clearing that attribute is what makes Finder fall back.
        run("SetFile", ["-a", "c", mountDir]);
    } catch (error) {
        primaryError = error;
    }
    try {
        detachVolume(mountDir);
    } catch (detachError) {
        // A detach failure must not mask the error that got us here.
        if (!primaryError) throw detachError;
        console.error(
            `[stripDmgVolumeIcon] detach failed during cleanup: ${detachError instanceof Error ? detachError.message : String(detachError)}`,
        );
    }
    if (primaryError) throw primaryError;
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
        stripVolumeIcon(mountDir);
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
