/**
 * Permission policy for ACP subagents. ACP has no sandbox: the only gate is
 * the agent's `session/request_permission` callback, answered here from the
 * definition's profile. An agent that never asks is never gated — the
 * profile is a cooperative boundary, and the docs/UI say so.
 */

import type {
    PermissionOption,
    RequestPermissionOutcome,
    ToolKind,
} from "@agentclientprotocol/sdk";
import type { AcpPermissionProfile } from "../../../agents/types.ts";

const READ_ONLY_KINDS: ReadonlySet<ToolKind> = new Set(["read", "search", "fetch", "think"]);
const WRITE_KINDS: ReadonlySet<ToolKind> = new Set(["edit", "move", "delete", "other"]);

/** Whether the profile lets the reported tool-call kind through. Absent/unknown kinds fail closed except under danger-full-access. */
export function permissionAllows(
    profile: AcpPermissionProfile,
    kind: ToolKind | null | undefined,
): boolean {
    if (profile === "danger-full-access") return true;
    if (kind == null) return false;
    if (READ_ONLY_KINDS.has(kind)) return true;
    if (profile === "workspace-write") return WRITE_KINDS.has(kind);
    return false;
}

/**
 * Answer one permission request from the options the agent offered. When the
 * agent offers no option matching the decision, the request is cancelled
 * rather than silently upgraded — picking an unmatched allow option would
 * grant more than the profile intends.
 */
export function resolvePermissionOutcome(
    options: readonly PermissionOption[],
    allow: boolean,
): RequestPermissionOutcome {
    const wanted = allow ? "allow_once" : "reject_once";
    const match = options.find((option) => option.kind === wanted);
    if (match !== undefined) return { outcome: "selected", optionId: match.optionId };
    return { outcome: "cancelled" };
}
