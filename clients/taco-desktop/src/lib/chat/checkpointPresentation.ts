import type { CheckpointEntry } from "@taco-ai/protocol";

// Pre-restore snapshots carry no `kind` field on the wire; the sidecar mints their
// label as `pre-restore of <id>` (see CheckpointManager.restore).
const PROTECTION_LABEL_PREFIX = "pre-restore of ";

export function isProtectionCheckpoint(checkpoint: CheckpointEntry): boolean {
    return checkpoint.label.startsWith(PROTECTION_LABEL_PREFIX);
}

/** `turn 3` → 3; returns null for protection snapshots or custom labels. */
export function checkpointTurnNumber(label: string): number | null {
    const match = /^turn (\d+)$/.exec(label);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isSafeInteger(value) ? value : null;
}

export function partitionSessionCheckpoints(checkpoints: readonly CheckpointEntry[]): {
    turns: CheckpointEntry[];
    backups: CheckpointEntry[];
} {
    const turns: CheckpointEntry[] = [];
    const backups: CheckpointEntry[] = [];
    for (const checkpoint of checkpoints) {
        if (isProtectionCheckpoint(checkpoint)) backups.push(checkpoint);
        else turns.push(checkpoint);
    }
    return { turns, backups };
}

/** Strip the workspace root for compact display; leave outside paths absolute. */
export function relativeCheckpointPath(
    filePath: string,
    workspaceRoot: string | undefined,
): string {
    if (!workspaceRoot) return filePath;
    const root = workspaceRoot.replace(/[\\/]+$/, "");
    if (filePath.startsWith(`${root}/`) || filePath.startsWith(`${root}\\`)) {
        return filePath.slice(root.length + 1);
    }
    return filePath;
}
