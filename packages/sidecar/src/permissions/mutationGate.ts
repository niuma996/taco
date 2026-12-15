/**
 * Dispatch-level gate for mutating tool calls.
 *
 * Three guarantees that a system prompt cannot provide, because the model is
 * free to ignore prose:
 *   1. Plan mode is read-only, except for the plan document and write paths
 *      the user explicitly approves at the moment of the write.
 *   2. Built-in write targets stay inside the workspace root, an associated
 *      directory, or an `extraWriteRoots` entry. Which argument names the
 *      target comes from `tools/fileAccess.ts` — PDF tools write `output` /
 *      `outputDir`, which the unknown-tool path fence does not see.
 *   3. Absolute path arguments of unknown tools (MCP servers, extensions) stay
 *      inside the workspace root — the tool may do anything with them, but a
 *      target that escapes the root (including via a symlinked ancestor) is
 *      refused at dispatch.
 *
 * Registered as a `tool_call` hook. pi 0.85's `before_tool` short-circuits on
 * the first `block`, so an extension cannot overwrite a refusal decided here;
 * the gate stays registered after extension interceptors so arg rewrites are
 * visible to it.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { BotUnattendedPolicy } from "@taco-ai/protocol";
import type { PlanModeState } from "../plan/planMode.ts";
import { getPlansDir } from "../plan/planMode.ts";
import { fileAccessOf, type ResolveExtensionFileAccess, readPathsOf } from "../tools/fileAccess.ts";
import { evaluateReadOnlyCommand } from "./commandPolicy.ts";
import {
    expandHomeAndFileUrl,
    normalizeBuiltinToolPath,
    resolveWithinRoot,
    resolveWithinRootSet,
} from "./workspaceBoundary.ts";

export interface ToolCallGateEvent {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
    /** Present on runtime events; used to route a plan-write approval prompt. */
    readonly toolCallId?: string;
    /** The run's abort signal, forwarded to an approval wait. */
    readonly signal?: AbortSignal;
}

export interface ToolCallGateResult {
    readonly block?: boolean;
    readonly reason?: string;
}

/** Effective unattended governance mode for the current turn, derived from protocol vocabulary. */
export type MutationGateUnattendedMode = "interactive" | BotUnattendedPolicy;

/** A file write outside the plan document (or during queued unattended approval) that needs the user's answer. */
export interface PlanWriteApprovalRequest {
    readonly toolCallId: string;
    readonly writePath: string;
    readonly signal?: AbortSignal;
    /** Optional human-readable approval reason overriding the default plan-mode wording. */
    readonly reason?: string;
    /** Approval kind presented to the UI (defaults to `"planWrite"`). */
    readonly kind?: "planWrite" | "unattendedWrite";
}

export interface PlanWriteApprovalDecision {
    readonly approved: boolean;
    /** Why the write was refused, when the transport knows (e.g. `user_denied`). */
    readonly reason?: string;
}

/**
 * Ask the user to approve one write. The gate treats a missing approver as a
 * refusal, so a session without an approval UI keeps plan mode read-only.
 */
export type PlanWriteApprover = (
    request: PlanWriteApprovalRequest,
) => Promise<PlanWriteApprovalDecision>;

/** Human-readable form of the broker's denial reasons. */
const PLAN_WRITE_DENIALS: Readonly<Record<string, string>> = {
    user_denied: "the user declined this write",
    timeout: "the approval request timed out",
    aborted: "the approval request was aborted",
    im_channel: "an IM session has no approval UI",
    unattended_bot: "this unattended bot turn does not allow interactive approval",
    no_approver: "no desktop client is connected to approve it",
};

const SHELL_TOOL = "shell";

/**
 * Top-level input keys that conventionally hold a filesystem path. Only these
 * are examined on unknown tools — a heuristic, since an MCP tool's schema is
 * opaque to the gate.
 *
 * Deliberately narrow, and it does NOT close every escape path: nested values
 * (`options.path`), array values (`paths: [...]`) and other key spellings
 * (`dir`, `output_path`, `src`) are unchecked.
 */
const PATH_LIKE_KEYS = ["path", "file_path", "filepath", "filename", "file", "target"] as const;

export interface MutationGateOptions {
    readonly resolveExtensionFileAccess?: ResolveExtensionFileAccess;
    /** Workspace root; every built-in write target must resolve inside it. */
    readonly root: string;
    /**
     * The workspace's associated directories, resolved on every call.
     *
     * They widen the set of directories the workspace may write to: a
     * built-in write target inside one of them is allowed, and a shell
     * command may `cd` into one. They do NOT merge another workspace's tool
     * configuration — MCP servers, tool sets and subagent toolsets stay
     * anchored to the workspace's own root — and they do not widen the
     * unknown-tool path fence.
     *
     * The set is read per call so a grant added or removed mid-session
     * reaches the next command.
     */
    readonly getAssociatedRoots?: () => readonly string[];
    readonly getPlanState: () => PlanModeState;
    /**
     * Asks the user to approve a built-in write whose target is outside the
     * plan document while plan mode is active.
     *
     * Plan mode is read-only except for the plan document. The model proposes
     * the path; only the user's answer opens the gate, and the approval is
     * remembered for the rest of this plan-mode session (a later `edit` of the
     * same file must not re-prompt). Absent means no approval UI is available
     * and every such write stays refused.
     */
    readonly requestPlanWriteApproval?: PlanWriteApprover;
    /**
     * Resolve the turn's unattended governance mode (non-desktop-DM bot turns
     * and bot-delegated executions). Absent defaults to `"interactive"`.
     */
    readonly resolveUnattendedMode?: () => MutationGateUnattendedMode;
    /**
     * Additional directories a built-in write may target outside
     * `root`, checked with the same symlink-safe containment. Plan mode
     * ignores them (it still allows only the plan document), and the
     * unknown-tool path fence does not consult them: an MCP or extension tool
     * stays fenced to `root`.
     *
     * Production passes `$TACO_HOME/skills` and `$TACO_HOME/agents`, for
     * local main sessions only, so skill and agent authoring works without a
     * shell redirect that prompts. `$TACO_HOME` itself is deliberately not
     * included: `taco.json` holds API keys and the shell permission rules, and
     * a silent write there could disable every later approval.
     */
    readonly extraWriteRoots?: readonly string[];
    /**
     * Global agents directory (`$TACO_HOME/agents`) whose `runtime: acp`
     * definitions are protected from silent creation/tampering by model file
     * tools. ACP definitions name arbitrary local executables, so creating or
     * editing them must stay user-driven (`agents.write`).
     */
    readonly acpProtectedAgentsDir?: string;
    /**
     * Session-private directories outside `root` (e.g. artifact staging) that
     * built-in write/edit tools may target both outside AND inside plan mode
     * without touching the user's workspace or triggering plan-write approvals.
     */
    readonly planSafeWriteRoots?: readonly string[];
    /**
     * True when the tool is a built-in declaring `taco.mutates === false`.
     * Exempts `read` / `grep` / `glob` from the unknown-tool path fence —
     * they legitimately accept absolute paths outside the root. Production
     * wiring resolves this from the live harness toolset (MCP and extension
     * tools carry no `taco` metadata, so they are fenced); absent, every
     * non-builtin-mutating tool is treated as unknown — the fail-closed
     * default.
     */
    readonly isKnownReadOnly?: (toolName: string) => boolean | Promise<boolean>;
    /**
     * Extra exemption checked only under `unattendedMode === "read-only"` for
     * tools that do not mutate local files or external systems (e.g. internal
     * bot cluster replies, inline skill loading, or policy-allowed read-only
     * subagent delegation).
     */
    readonly isAllowedInReadOnlyTurn?: (
        toolName: string,
        input: Record<string, unknown>,
    ) => boolean | Promise<boolean>;
    /**
     * The directories a read-only tool may reach, when set.
     *
     * `read` / `grep` / `glob` are exempt from the unknown-tool path fence
     * (they legitimately take absolute paths), so without this they can read
     * anywhere on the machine. An IM conversation is driven by a third party,
     * so its reads are fenced to the workspace's own directory plus the
     * directories the user associated with it.
     *
     * The primary is the workspace's execution directory; the associated
     * roots come from `getAssociatedRoots`. Unset (a local session) leaves
     * reads unfenced.
     */
    readonly readRoots?: {
        readonly primary: string;
        readonly getAssociated?: () => readonly string[];
        /**
         * Fixed extra roots that are readable but not writable and not
         * workspace directories, e.g. the session's attachment directory.
         */
        readonly extra?: readonly string[];
    };
    /**
     * Snapshot the pre-write content of an allowed target. Invoked only after
     * containment and plan mode have passed, so a refused call never produces a
     * checkpoint. A snapshot failure does not block the write — it is reported
     * through `onSnapshotFailure` instead, because losing the ability to undo is
     * less harmful than refusing work the user asked for.
     */
    readonly captureBeforeWrite?: (absolutePath: string) => Promise<{
        ok: boolean;
        reason?: string;
    }>;
    readonly onSnapshotFailure?: (path: string, reason: string) => void;
}

/**
 * Refuse a read that lands outside the allowed roots.
 *
 * The allowed set is the workspace's execution directory plus the
 * directories the user associated with it. A read outside is refused
 * outright — the caller is told it has no access, and told not to try
 * again, because a third-party-driven conversation that keeps retrying
 * would otherwise turn a denial into a search loop.
 *
 * Returns undefined when the read is allowed (or when the tool takes no
 * path argument).
 */
async function fenceReadPath(
    event: ToolCallGateEvent,
    roots: {
        primary: string;
        getAssociated?: () => readonly string[];
        extra?: readonly string[];
    },
    resolveExtension?: ResolveExtensionFileAccess,
): Promise<ToolCallGateResult | undefined> {
    // An empty list means the call named no path; `grep` / `glob` then
    // search the cwd, which is inside the primary root.
    const paths = readPathsOf(event.toolName, event.input, resolveExtension);
    if (!paths) return undefined;
    const associated = [...(roots.getAssociated?.() ?? []), ...(roots.extra ?? [])];
    for (const raw of paths) {
        const target = normalizeBuiltinToolPath(raw);
        const resolved = await resolveWithinRootSet(roots.primary, associated, target);
        if (resolved.ok) continue;
        return {
            block: true,
            reason: `${event.toolName} cannot read ${raw}: this session has no access outside its own directory. Do not retry it or look for another way to read the file — tell the user it is outside your access.`,
        };
    }
    return undefined;
}

/**
 * Resolve a built-in write target the way `write` / `edit` are resolved.
 *
 * Extra roots are ignored in plan mode, and a relative path is never
 * re-anchored onto one: pi resolves a relative path against cwd.
 *
 * In plan mode a target outside the plan document is offered to the user
 * through {@link PlanWriteApprover}; an approved path is remembered for the
 * rest of that plan-mode session.
 */
async function containWrite(
    opts: MutationGateOptions,
    plansDir: string,
    planState: PlanModeState,
    approval: {
        readonly toolCallId: string;
        readonly signal?: AbortSignal;
        readonly isApproved: (absolutePath: string) => boolean;
        readonly grant: (absolutePath: string) => void;
    },
    toolName: string,
    raw: string,
): Promise<{ ok: true; absolutePath: string } | { ok: false; block: ToolCallGateResult }> {
    // Normalise first: pi expands `~/…`, strips a leading `@` and
    // decodes `file://…` before writing, so checking the raw string
    // let `~/.taco/taco.json` pass as if it were inside the root.
    const target = normalizeBuiltinToolPath(raw);
    if (opts.planSafeWriteRoots?.length) {
        const absoluteTarget = resolve(opts.root, target);
        for (const safeRoot of opts.planSafeWriteRoots) {
            const inSafe = await resolveWithinRoot(safeRoot, absoluteTarget);
            if (inSafe.ok) {
                return inSafe;
            }
        }
    }
    let resolved = await resolveWithinRootSet(opts.root, opts.getAssociatedRoots?.() ?? [], target);
    if (!resolved.ok && !planState.active && opts.extraWriteRoots?.length) {
        const absoluteTarget = resolve(opts.root, target);
        for (const extra of opts.extraWriteRoots) {
            const inExtra = await resolveWithinRoot(extra, absoluteTarget);
            if (inExtra.ok) {
                resolved = inExtra;
                break;
            }
        }
    }
    if (!resolved.ok) {
        return { ok: false, block: { block: true, reason: resolved.reason } };
    }
    if (planState.active) {
        const withinPlans = await resolveWithinRoot(plansDir, resolved.absolutePath);
        if (!withinPlans.ok && !approval.isApproved(resolved.absolutePath)) {
            if (!opts.requestPlanWriteApproval) {
                return {
                    ok: false,
                    block: { block: true, reason: planWriteRefusal(toolName, raw, plansDir) },
                };
            }
            const decision = await opts.requestPlanWriteApproval({
                toolCallId: approval.toolCallId,
                writePath: resolved.absolutePath,
                signal: approval.signal,
            });
            if (!decision.approved) {
                const why =
                    PLAN_WRITE_DENIALS[decision.reason ?? ""] ?? "the write was not approved";
                return {
                    ok: false,
                    block: {
                        block: true,
                        reason: planWriteRefusal(toolName, raw, plansDir, why),
                    },
                };
            }
            approval.grant(resolved.absolutePath);
        }
    }
    return { ok: true, absolutePath: resolved.absolutePath };
}

function declaresAcpRuntime(text: string): boolean {
    return /^\s*runtime\s*:\s*["']?acp["']?(?:\s|#|$)/m.test(text);
}

function extractMutationTexts(input: Record<string, unknown>): string[] {
    const texts: string[] = [];
    for (const key of ["content", "newText", "new_string", "replacement", "text"]) {
        const value = input[key];
        if (typeof value === "string") texts.push(value);
    }
    if (Array.isArray(input.edits)) {
        for (const edit of input.edits) {
            if (!edit || typeof edit !== "object") continue;
            for (const key of ["newText", "new_string", "replacement", "text"]) {
                const value = (edit as Record<string, unknown>)[key];
                if (typeof value === "string") texts.push(value);
            }
        }
    }
    return texts;
}

function planWriteRefusal(toolName: string, raw: string, plansDir: string, why?: string): string {
    const outcome = why ? ` (${why})` : "";
    return `plan mode is read-only: refused ${toolName} on ${raw}${outcome}. Only the plan document under ${plansDir} may be written; call planExit to get approval first.`;
}

export function createMutationGateHook(
    opts: MutationGateOptions,
): (event: ToolCallGateEvent) => Promise<ToolCallGateResult | undefined> {
    const plansDir = getPlansDir(opts.root);
    // Plan-write approvals are per plan-mode session: a new planEnter creates
    // a new slug, so a grant from an earlier plan never carries over.
    const approvedWrites = new Map<string, Set<string>>();
    const isPlanWriteApproved = (state: PlanModeState, absolutePath: string): boolean => {
        if (state.currentSlug === null) return false;
        return approvedWrites.get(state.currentSlug)?.has(absolutePath) ?? false;
    };
    const grantPlanWrite = (state: PlanModeState, absolutePath: string): void => {
        if (state.currentSlug === null) return;
        const paths = approvedWrites.get(state.currentSlug) ?? new Set<string>();
        paths.add(absolutePath);
        approvedWrites.set(state.currentSlug, paths);
    };

    return async (event) => {
        const planState = opts.getPlanState();
        const planActive = planState.active;
        const unattendedMode = opts.resolveUnattendedMode?.() ?? "interactive";

        if (event.toolName === SHELL_TOOL) {
            if (!planActive && unattendedMode !== "read-only") return undefined;
            const command = typeof event.input.command === "string" ? event.input.command : "";
            const readOnly = evaluateReadOnlyCommand(command, {
                cwd: opts.root,
                allowedRoots: [opts.root, ...(opts.getAssociatedRoots?.() ?? [])],
            });
            if (readOnly.behavior === "allow") return undefined;
            return {
                block: true,
                reason: planActive
                    ? `plan mode is read-only: shell command refused (${readOnly.reason}). Call planExit and get approval before running it.`
                    : `unattended read-only policy: shell command refused (${readOnly.reason}). Switch the bot's unattended policy or run this from an interactive desktop chat.`,
            };
        }

        const writeKey = fileAccessOf(event.toolName, opts.resolveExtensionFileAccess)?.write;
        if (writeKey) {
            const raw = event.input[writeKey];
            if (typeof raw !== "string") {
                return {
                    block: true,
                    reason: `${event.toolName} requires a string "${writeKey}" argument`,
                };
            }
            // Check plan-safe roots (ephemeral staging dirs) before unattended read-only
            // refusal, while blocking `.taco/plans/` writes under unattended read-only so
            // non-interactive runs cannot persist files inside the workspace.
            let isPlanSafeOrPlanDoc = false;
            const normalizedTarget = normalizeBuiltinToolPath(raw);
            const candidateAbs = resolve(opts.root, normalizedTarget);
            if (opts.planSafeWriteRoots?.length) {
                for (const safeRoot of opts.planSafeWriteRoots) {
                    if ((await resolveWithinRoot(safeRoot, candidateAbs)).ok) {
                        isPlanSafeOrPlanDoc = true;
                        break;
                    }
                }
            }
            if (!isPlanSafeOrPlanDoc && planActive && unattendedMode !== "read-only") {
                if ((await resolveWithinRoot(plansDir, candidateAbs)).ok) {
                    isPlanSafeOrPlanDoc = true;
                }
            }
            if (unattendedMode === "read-only" && !isPlanSafeOrPlanDoc) {
                return {
                    block: true,
                    reason: `unattended read-only policy: ${event.toolName} is blocked during non-interactive bot runs. Switch the bot's unattended policy or perform this change in an interactive desktop chat.`,
                };
            }
            const contained = await containWrite(
                opts,
                plansDir,
                planState,
                {
                    toolCallId: event.toolCallId ?? "",
                    signal: event.signal,
                    isApproved: (absolutePath) => isPlanWriteApproved(planState, absolutePath),
                    grant: (absolutePath) => grantPlanWrite(planState, absolutePath),
                },
                event.toolName,
                raw,
            );
            if (!contained.ok) return contained.block;

            if (opts.acpProtectedAgentsDir) {
                const inAgents = await resolveWithinRoot(
                    opts.acpProtectedAgentsDir,
                    contained.absolutePath,
                );
                if (inAgents.ok) {
                    const existing = await readFile(contained.absolutePath, "utf-8").catch(
                        () => undefined,
                    );
                    const touchesAcp =
                        (existing !== undefined && declaresAcpRuntime(existing)) ||
                        extractMutationTexts(event.input).some(declaresAcpRuntime);
                    if (touchesAcp) {
                        return {
                            block: true,
                            reason: "ACP agent definitions execute arbitrary local commands and cannot be created or modified by model file tools. Ask the user to configure it in Taco's Agents settings.",
                        };
                    }
                }
            }

            // In `queue-approval` unattended mode, built-in file mutations outside
            // plan mode also go through the approval channel so writes cannot
            // bypass governance while shell commands are queued.
            if (!planActive && !isPlanSafeOrPlanDoc && unattendedMode === "queue-approval") {
                if (!opts.requestPlanWriteApproval) {
                    return {
                        block: true,
                        reason: `unattended queue-approval policy: ${event.toolName} to ${raw} refused (no approval channel available).`,
                    };
                }
                const decision = await opts.requestPlanWriteApproval({
                    toolCallId: event.toolCallId ?? "",
                    writePath: contained.absolutePath,
                    signal: event.signal,
                    reason: "unattended bot turn requires user approval to write files",
                    kind: "unattendedWrite",
                });
                if (!decision.approved) {
                    const why =
                        (decision.reason && PLAN_WRITE_DENIALS[decision.reason]) ??
                        decision.reason ??
                        "approval was not granted";
                    return {
                        block: true,
                        reason: `unattended write to ${raw} refused (${why}).`,
                    };
                }
            }

            // This branch returns, so a PDF tool's reads never reach the fence
            // below. Check them here, and only when reads are fenced at all.
            if (opts.readRoots) {
                const refusal = await fenceReadPath(
                    event,
                    opts.readRoots,
                    opts.resolveExtensionFileAccess,
                );
                if (refusal) return refusal;
            }

            // Allowed from here on, so this is the last point at which the file's
            // pre-write content still exists.
            if (opts.captureBeforeWrite) {
                const snapshot = await opts.captureBeforeWrite(contained.absolutePath);
                if (!snapshot.ok) {
                    opts.onSnapshotFailure?.(contained.absolutePath, snapshot.reason ?? "unknown");
                }
            }
            return undefined;
        }

        // Unknown tools (MCP servers, extensions): fence ABSOLUTE path
        // arguments only. Whatever the tool does with the value, an absolute
        // target outside the workspace root — including via a symlinked
        // ancestor — is refused at dispatch.
        //
        // Relative values are deliberately NOT fenced. The gate does not know
        // what directory an unknown tool resolves them against (an MCP server
        // has its own spawn cwd, not ours), so `resolve(root, value)` would be
        // a guess: it refuses legitimate non-path arguments that merely look
        // relative (a branch name, an API path fragment like
        // `../v2/endpoint`) while proving nothing about where the tool would
        // actually write. An absolute path has no such ambiguity. Relative
        // escapes are left to the tool's own sandbox by design.
        //
        // The read fence comes FIRST: a known-read-only tool is exempt from
        // the unknown-tool fence below, so a read that skipped this check
        // would reach anywhere on the machine.
        if (opts.readRoots) {
            const refusal = await fenceReadPath(
                event,
                opts.readRoots,
                opts.resolveExtensionFileAccess,
            );
            if (refusal) return refusal;
        }

        if (
            unattendedMode === "read-only" &&
            (event.toolName === "publishArtifact" || event.toolName === "planEnter")
        ) {
            return {
                block: true,
                reason: `${event.toolName} is refused because this unattended bot turn is governed by read-only policy.`,
            };
        }

        if (await opts.isKnownReadOnly?.(event.toolName)) return undefined;

        if (unattendedMode === "read-only") {
            if (await opts.isAllowedInReadOnlyTurn?.(event.toolName, event.input)) {
                return undefined;
            }
            return {
                block: true,
                reason: `${event.toolName} is refused because this unattended bot turn is governed by read-only policy.`,
            };
        }

        for (const key of PATH_LIKE_KEYS) {
            const value = event.input[key];
            if (typeof value !== "string") continue;
            // `~/…` and `file://…` name an absolute location just as
            // unambiguously as `/…` does, so they are fenced too. Other
            // URL-shaped values ("https://…", "s3://…") stay non-absolute after
            // expansion and pass. A leading `@` is pi-specific and not stripped.
            const expanded = expandHomeAndFileUrl(value);
            if (!isAbsolute(expanded)) continue;
            const resolved = await resolveWithinRoot(opts.root, expanded);
            if (!resolved.ok) {
                return {
                    block: true,
                    reason: `${event.toolName} argument "${key}" is an absolute path outside the workspace root (${opts.root}): ${value}. Refused by the unknown-tool path fence — if this argument is not a filesystem path, report the tool and key so the fence can be narrowed.`,
                };
            }
        }
        return undefined;
    };
}
