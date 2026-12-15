import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionId } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import type { TaskList } from "./taskTypes.ts";

const log = createLogger("tasks");

/**
 * Current on-disk schema version for task lists. Files from a newer sidecar
 * are skipped rather than parsed with a stale shape; files that carry no
 * `schemaVersion` at all predate versioning and are skipped too.
 */
const TASK_LIST_SCHEMA_VERSION = 1;

export async function saveTaskListToDisk(baseDir: string, list: TaskList): Promise<void> {
    await mkdir(baseDir, { recursive: true });
    const filePath = join(baseDir, `${list.id}.json`);
    // Published by rename: a crash mid-write must not leave a truncated task
    // list, because the same file is the only record of a session's tasks.
    await writeJsonAtomic(
        filePath,
        { schemaVersion: TASK_LIST_SCHEMA_VERSION, ...list },
        { indent: 2 },
    );
}

/** Parse one task list, skipping files whose schema version we cannot honour. */
function parseTaskList(content: string, filePath: string): TaskList | undefined {
    const parsed = JSON.parse(content) as TaskList;
    const version: unknown = parsed.schemaVersion;
    if (typeof version !== "number") {
        log.warn(`skipping task file ${filePath}: missing schemaVersion`);
        return undefined;
    }
    if (version > TASK_LIST_SCHEMA_VERSION) {
        log.warn(`skipping task file ${filePath}: unsupported schemaVersion ${version}`);
        return undefined;
    }
    return parsed;
}

/** Read every *.json task list under a directory (used to hydrate on attach).
 *  Returns [] when the directory does not exist. */
export async function loadAllTaskLists(baseDir: string): Promise<TaskList[]> {
    let files: string[];
    try {
        files = await readdir(baseDir);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
    const lists: TaskList[] = [];
    for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const p = join(baseDir, file);
        try {
            const content = await readFile(p, "utf-8");
            const parsed = parseTaskList(content, p);
            if (parsed) lists.push(parsed);
        } catch (err) {
            // best-effort: skip corrupt entries so one bad file doesn't block attach
            log.warn(`skipping corrupt task file ${p}: ${(err as Error).message}`);
        }
    }
    return lists;
}

/** `<sessionsRoot>/<sid>/tasks` — task state shares `sessionsRoot` with JsonlSessionRepo. */
export function sessionTasksDir(sessionId: SessionId, sessionsRoot: string): string {
    return join(sessionsRoot, sessionId, "tasks");
}
