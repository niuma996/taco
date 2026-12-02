/**
 * Skill hot reload — watches the skill directories, debounces the fs-event
 * burst, and runs the injected rescan through a SingleFlight so concurrent
 * bursts (and an explicit reload racing a debounced one) collapse into one
 * in-flight scan.
 *
 * Split out of `WorkspaceRuntime` because it owns a real lifecycle — chokidar
 * handle, debounce timer, in-flight scan — that nothing else in the workspace
 * touches. The workspace only declares which dirs to watch and decides what
 * "apply the scan" means.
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
     * The directories to watch, resolved NOW.
     *
     * A thunk, not a value: the watched set follows the configuration, and
     * an associated directory can be granted the skills layer while the
     * workspace is already live. A captured list would leave that directory
     * unwatched — a skill written there would never be picked up.
     *
     * Takes precedence over `skillDirs` when both are given.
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
            if (initial.length > 0) {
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
        // chokidar v4 watches the nearest *existing* ancestor of a missing
        // path and reports it once it appears — but only when some ancestor
        // exists. For a path whose whole parent chain is absent (the common
        // first-run case for `<cwd>/.taco/skills`, since `.taco/` itself is
        // only created lazily), chokidar watches nothing and never emits.
        // Verified against chokidar 4.0.3: `getWatched()` is `{}` and the
        // first `mkdir -p` + SKILL.md write produces zero events. So ensure
        // the taco-owned leaf exists first (`<cwd>/.taco/skills`,
        // `$TACO_HOME/skills`). mkdir is idempotent and these are taco's own
        // dirs; we deliberately do NOT watch an ancestor like `cwd`, because
        // that would fire a rescan on every unrelated file change in the
        // project. `~/.claude/skills` / `~/.pi/skills` belong to other tools
        // — never created here; for those the parent dir already exists, so
        // the nearest-ancestor fallback works.
        for (const dir of skillDirs) {
            this.ensureWatchableDir(dir);
        }
        // Only SKILL.md matters for hot reload: skill metadata/instructions
        // live there, while every other file under a skill dir (helper
        // scripts, templates, images, node_modules…) is read lazily at
        // invocation time. The bundled sidecar has no fsevents, so chokidar
        // falls back to per-file fs.watch — watching whole dirs holds one fd
        // per file (measured: +778 fds for ~450 skill files). Filtering
        // non-SKILL.md files out of the watch drops that to ~148 (the
        // SKILL.md files plus the directories chokidar must keep watching to
        // discover newly added skills). Directories are never ignored here:
        // pruning one would hide a SKILL.md created inside it later.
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
