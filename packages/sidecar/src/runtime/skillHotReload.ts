/**
 * SkillHotReloader — watches skill dirs, debounces fs burst, runs injected rescan via SingleFlight (overlapping bursts/manual reload collapse to one scan).
 * Owns chokidar handle, debounce timer, flight lifecycle (split from WorkspaceRuntime); workspace only supplies dirs and applyScan.
 */

import { existsSync, mkdirSync } from "node:fs";
import { basename } from "node:path";
import type { SkillDiagnosticEntry } from "@taco-ai/protocol";
import { type FSWatcher, watch as watchFs } from "chokidar";
import { SingleFlight } from "../lib/async.ts";
import { createLogger } from "../lib/logger.ts";
import type { SkillScanResult, TacoSkill } from "../skills/tacoSkill.ts";

const log = createLogger("workspace.skillHotReload");

/**
 * How long to wait after the last skill-directory fs event before rescanning.
 * One `SKILL.md` save is normally several events in quick succession (write +
 * rename + parent-dir touch), and an editor's atomic-save dance can add more,
 * so the timer is reset on every event and only the trailing one reloads.
 */
const SKILL_RELOAD_DEBOUNCE_MS = 300;

export interface SkillHotReloadOptions {
    /** Directories to watch; empty or absent disables the watcher entirely. */
    readonly skillDirs?: readonly string[];
    /**
     * resolveWatchDirs thunk — resolves current watch dirs now (associated dir can gain skills layer while workspace live; captured list would miss it). Takes precedence over skillDirs.
     */
    readonly resolveWatchDirs?: () => readonly string[];
    /**
     * Rescan callback injected by `SidecarServer`. Absent in direct-construction
     * tests, where reloads are deliberately a no-op.
     */
    readonly reloadSkills?: () => Promise<SkillScanResult>;
    /** Diagnostics produced by the cold-start scan. */
    readonly initialDiagnostics?: readonly SkillDiagnosticEntry[];
    /** Apply a completed scan; the workspace owns what "applied" means. */
    readonly applyScan: (skills: TacoSkill[]) => void;
}

export class SkillHotReloader {
    /** Replaced wholesale on every scan: these describe the current on-disk
     *  state, not a running history. */
    private diagnostics: readonly SkillDiagnosticEntry[];
    private readonly applyScan: SkillHotReloadOptions["applyScan"];
    /** Built only when a scanner was injected, so its factory never faces an
     *  absent callback — the gate and the flight are the same field. */
    private readonly flight?: SingleFlight<"skills", SkillScanResult>;
    /** The live watch list; absent when the set is fixed for the workspace's life. */
    private readonly resolveWatchDirs?: () => readonly string[];
    private watcher?: FSWatcher;
    /** The directories the watcher currently covers. */
    private watchedDirs: string[] = [];
    private debounce?: NodeJS.Timeout;
    /** Resolves once chokidar has completed its initial scan; undefined when no
     *  watcher was created. Tests await this before creating a file; production
     *  need not, because events before readiness are covered by the cold-start
     *  scan. */
    readonly ready?: Promise<void>;

    constructor(options: SkillHotReloadOptions) {
        this.diagnostics = options.initialDiagnostics ?? [];
        this.applyScan = options.applyScan;
        this.resolveWatchDirs = options.resolveWatchDirs;
        // Only set up a scan flight (and a watcher) when a scanner is given.
        // `SidecarServer.buildWorkspace` always passes both, but direct
        // construction (unit tests, and any future non-fs caller) getting
        // neither is the correct default: no watcher, no dependency on
        // chokidar's filesystem semantics.
        const reload = options.reloadSkills;
        if (reload) {
            this.flight = new SingleFlight<"skills", SkillScanResult>(() => reload());
            const initial = options.resolveWatchDirs?.() ?? options.skillDirs ?? [];
            // Tests opt out of chokidar fs watching (slow FSWatcher close); manual reload still works.
            if (initial.length > 0 && process.env.TACO_DISABLE_SKILL_HOT_RELOAD !== "1") {
                const { watcher, ready } = this.startWatcher(initial);
                this.watcher = watcher;
                this.watchedDirs = [...initial];
                this.ready = ready;
            }
        }
    }

    /** Current on-disk diagnostics; replaced on every completed scan. */
    currentDiagnostics(): readonly SkillDiagnosticEntry[] {
        return this.diagnostics;
    }

    /** Re-scan and apply. No-op when no scan callback was injected. */
    async reloadNow(): Promise<void> {
        const flight = this.flight;
        if (!flight) return;
        // Align the watcher with the set the scan is about to read, so a
        // directory that just entered the configuration is watched from now
        // on — not from the next grant.
        this.reconcileWatcher();
        const { skills, diagnostics } = await flight.run("skills");
        this.diagnostics = diagnostics;
        this.applyScan(skills);
    }

    async dispose(): Promise<void> {
        if (this.debounce) clearTimeout(this.debounce);
        await this.watcher?.close();
    }

    /**
     * Make the watcher cover exactly the current watch list.
     *
     * Chokidar watches a fixed set of paths, so a directory that enters the
     * configuration later has to be added explicitly — and one that leaves
     * has to be unwatched, or its edits keep triggering rescans of a
     * configuration that no longer includes it.
     */
    private reconcileWatcher(): void {
        const watcher = this.watcher;
        const resolve = this.resolveWatchDirs;
        if (!watcher || !resolve) return;
        const next = [...new Set(resolve())];
        const current = new Set(this.watchedDirs);
        const added = next.filter((dir) => !current.has(dir));
        const removed = this.watchedDirs.filter((dir) => !next.includes(dir));
        if (added.length === 0 && removed.length === 0) return;
        for (const dir of added) this.ensureWatchableDir(dir);
        if (added.length > 0) watcher.add(added);
        if (removed.length > 0) void watcher.unwatch(removed);
        this.watchedDirs = next;
    }

    /**
     * Ensure a directory chokidar can watch actually exists.
     *
     * Same rule as the constructor: chokidar watches the nearest existing
     * ancestor, so a missing path whose whole parent chain is absent is
     * watched as nothing.
     */
    private ensureWatchableDir(dir: string): void {
        if (!dir.includes("/.taco/")) return;
        try {
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        } catch (e) {
            log.warn(
                `could not create skill dir ${dir} for watching: ${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }

    private startWatcher(skillDirs: readonly string[]): {
        watcher: FSWatcher;
        ready: Promise<void>;
    } {
        // Ensure taco-owned skill dirs exist before chokidar watch: chokidar v4 only watches nearest EXISTING ancestor; if whole parent chain missing (common first-run .taco/skills), getWatched() stays {} and first mkdir+SKILL.md produces zero events.
        // Idempotent mkdir for taco dirs only (never watch cwd ancestor → would rescan on every project file change; never mkdir ~/.claude/skills or ~/.pi/skills which belong to other tools).
        for (const dir of skillDirs) {
            this.ensureWatchableDir(dir);
        }
        // Ignore non-SKILL.md files in watch: only SKILL.md changes affect metadata/instructions (other files read lazily at invocation). Bundled sidecar lacks fsevents → per-file fs.watch; filtering cut fds from ~778 (for ~450 skill files) to ~148. Never ignore directories (pruning would hide new SKILL.md inside).
        const watcher = watchFs([...skillDirs], {
            ignoreInitial: true,
            ignored: (path, stats) => Boolean(stats?.isFile()) && basename(path) !== "SKILL.md",
        });
        const ready = new Promise<void>((resolve) => {
            watcher.once("ready", () => resolve());
        });
        watcher.on("all", () => {
            // One timer field, reset on every event — see
            // SKILL_RELOAD_DEBOUNCE_MS for why only the trailing event in
            // a burst should reload.
            if (this.debounce) clearTimeout(this.debounce);
            this.debounce = setTimeout(() => {
                this.reloadNow().catch((e) => {
                    log.warn(
                        `skill hot reload failed: ${e instanceof Error ? e.message : String(e)}`,
                    );
                });
            }, SKILL_RELOAD_DEBOUNCE_MS);
        });
        watcher.on("error", (e) => {
            log.warn(`skill watcher error: ${e instanceof Error ? e.message : String(e)}`);
        });
        return { watcher, ready };
    }
}
