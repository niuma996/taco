/**
 * activation — per-workspace extension activation.
 *
 * Merges process-level contributions (from `ExtensionRegistry`) with
 * per-workspace contributions into a frozen `WorkspaceExtensionSet`.
 *
 * ⚠ Import constraint: MUST NOT import from `../runtime/*` — would create an
 *   `extensions → runtime → extensions` cycle.
 */

import type {
    ContextHook,
    ExtensionDisposer,
    ExtensionSource,
    ExtensionToolCandidateWithSource,
    SessionActivatorContext,
    SessionContribution,
    SessionRunEndEvent,
    SessionRunEndHook,
    SystemPromptContributor,
    ToolCallHook,
    WorkspaceContribution,
} from "@taco-ai/extension-api";
import type { ExtensionSessionFailure, ExtensionWorkspaceStatus } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import type {
    ContextHookBuckets,
    ExtensionRegistry,
    SessionActivatorEntry,
    ToolResultHookBuckets,
} from "./registry.ts";

import { WorkspaceExtensionDiagnostics } from "./workspaceDiagnostics.ts";

const log = createLogger("taco-ext");

interface OwnedDisposer {
    readonly name: string;
    readonly dispose: ExtensionDisposer;
}

// One budget per scope bounds asynchronous extension cleanup during detach/shutdown.
const CLEANUP_TIMEOUT_MS = 5000;

/**
 * How many sessions' activation failures a workspace keeps.
 *
 * The plugin panel shows the newest ones; older sessions are gone from the
 * panel's view and their diagnosis no longer helps.
 */
const MAX_SESSION_FAILURES = 20;

async function awaitCleanup(task: Promise<void>, deadline: number, label: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const remaining = deadline - Date.now();
        const completed = await Promise.race([
            task.then(() => true),
            remaining > 0
                ? new Promise<boolean>((resolve) => {
                      timer = setTimeout(() => resolve(false), remaining);
                  })
                : Promise.resolve(false),
        ]);
        if (!completed) log.warn(`${label} exceeded extension cleanup timeout`);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

async function disposeOwned(
    disposers: readonly OwnedDisposer[],
    deadline = Date.now() + CLEANUP_TIMEOUT_MS,
): Promise<void> {
    for (const entry of [...disposers].reverse()) {
        const task = Promise.resolve()
            .then(() => entry.dispose())
            .catch((error) => {
                log.warn(
                    `extension "${entry.name}" disposer failed: ${error instanceof Error ? error.message : String(error)}`,
                );
            });
        await awaitCleanup(task, deadline, `extension "${entry.name}" disposer`);
    }
}

export class SessionExtensionSet {
    private readonly disposers: OwnedDisposer[] = [];
    private readonly runEndHooks: Array<{
        name: string;
        hook: SessionRunEndHook;
        ctx: SessionActivatorContext;
    }> = [];
    private readonly pending = new Set<Promise<void>>();
    private readonly disposal: { promise?: Promise<void> } = {};
    private disposed = false;

    constructor(
        private readonly ctx: SessionActivatorContext,
        /** Runs once when the session scope ends; see `dispose`. */
        private readonly onDispose?: () => void,
    ) {}

    addContribution(name: string, contribution: SessionContribution, ctx = this.ctx): void {
        for (const hook of contribution.runEndHooks ?? [])
            this.runEndHooks.push({ name, hook, ctx });
        for (const dispose of contribution.disposers ?? []) this.disposers.push({ name, dispose });
    }

    listenerCount(): number {
        return this.runEndHooks.length;
    }

    notifyRunEnd(status: SessionRunEndEvent["status"]): void {
        if (this.disposed) return;
        for (const { name, hook, ctx } of this.runEndHooks) {
            const event: SessionRunEndEvent = { ...ctx, status };
            try {
                const result = hook(event);
                if (!result || typeof result.then !== "function") continue;
                const tracked = Promise.resolve(result)
                    .catch((error) => {
                        log.warn(
                            `extension "${name}" run-end listener failed: ${error instanceof Error ? error.message : String(error)}`,
                        );
                    })
                    .finally(() => this.pending.delete(tracked));
                this.pending.add(tracked);
            } catch (error) {
                log.warn(
                    `extension "${name}" run-end listener threw: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
    }

    dispose(): Promise<void> {
        this.disposal.promise ??= this.disposeNow();
        return this.disposal.promise;
    }

    private async disposeNow(): Promise<void> {
        this.disposed = true;
        this.onDispose?.();
        const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
        await awaitCleanup(
            Promise.all([...this.pending]).then(() => {}),
            deadline,
            "run-end listeners",
        );
        await disposeOwned(this.disposers, deadline);
    }
}

/**
 * Contributions are frozen at workspace activation time. Diagnostics record only
 * what the workspace activators contributed, independently of startup registrations.
 */
export class WorkspaceExtensionSet {
    /**
     * Session activators that failed, per session.
     *
     * Bounded: a long-lived workspace keeps only the most recent failures, so
     * a plugin that breaks every session cannot grow this without limit.
     */
    private readonly _sessionFailures = new Map<string, ExtensionSessionFailure[]>();
    private readonly _toolsWithSource: NonNullable<WorkspaceContribution["tools"]> = [];
    private readonly _toolCandidates: ExtensionToolCandidateWithSource[] = [];
    private readonly _systemPromptContributors: SystemPromptContributor[] = [];
    private readonly _contextHooks: ContextHookBuckets = {
        builtins: [],
        external: [],
    };
    private readonly _toolCallHooks: ToolCallHook[] = [];
    private readonly _toolResultHooks: ToolResultHookBuckets = {
        builtins: [],
        external: [],
    };
    private readonly _commandPermissionRules: string[] = [];
    private readonly _sessionActivators: SessionActivatorEntry[] = [];
    private readonly _disposers: OwnedDisposer[] = [];
    private readonly disposal: { promise?: Promise<void> } = {};

    private readonly diagnostics = new WorkspaceExtensionDiagnostics();

    recordActivation(
        name: string,
        contribution?: WorkspaceContribution,
        failure?: string,
        reason?: string,
    ): void {
        this.diagnostics.record(name, contribution, failure, reason);
    }

    activationReport(): Promise<ExtensionWorkspaceStatus[]> {
        return this.diagnostics.report();
    }

    addContribution(
        source: ExtensionSource,
        c: WorkspaceContribution,
        extName = "unknown",
        config: Readonly<Record<string, unknown>> = Object.freeze({}),
    ): void {
        const bucket = source === "builtin" ? "builtins" : "external";
        if (c.contextHooks) {
            this._contextHooks[bucket].push(...c.contextHooks);
        }
        if (c.toolCallHooks) {
            this._toolCallHooks.push(...c.toolCallHooks);
        }
        if (c.toolResultHooks) {
            this._toolResultHooks[bucket].push(...c.toolResultHooks);
        }
        if (c.tools) {
            for (const t of c.tools) this._toolsWithSource.push(t);
        }
        if (c.toolCandidates) {
            this._toolCandidates.push(...c.toolCandidates);
        }
        for (const activator of c.sessionActivators ?? []) {
            this._sessionActivators.push({ source, extName, activator, config });
        }
        for (const dispose of c.disposers ?? []) this._disposers.push({ name: extName, dispose });
        if (c.commandPermissionRules) {
            this._commandPermissionRules.push(...c.commandPermissionRules);
        }
        if (c.systemPrompt) {
            this._systemPromptContributors.push(c.systemPrompt);
        }
    }

    addSessionActivator(entry: SessionActivatorEntry): void {
        this._sessionActivators.push(entry);
    }

    async activateSession(ctx: SessionActivatorContext): Promise<SessionExtensionSet> {
        // A fresh activation replaces the previous verdict: a retry that
        // succeeds must not leave the old failure reason on screen.
        this._sessionFailures.delete(ctx.sessionId);
        const set = new SessionExtensionSet(ctx, () => this.clearSessionFailures(ctx.sessionId));
        for (const entry of this._sessionActivators) {
            try {
                const extensionCtx = { ...ctx, config: entry.config ?? Object.freeze({}) };
                const contribution = await entry.activator(extensionCtx);
                if (contribution) set.addContribution(entry.extName, contribution, extensionCtx);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                this.recordSessionFailure(ctx.sessionId, entry.extName, reason);
                log.warn(`session activator "${entry.extName}" failed: ${reason}`);
            }
        }
        return set;
    }

    /**
     * Note that a session activator failed.
     *
     * Scoped to the workspace that ran it, and replaced on a later successful
     * activation of the same session: a retry that works clears the failure
     * rather than leaving a stale reason on screen.
     */
    private recordSessionFailure(sessionId: string, name: string, reason: string): void {
        const failures = this._sessionFailures.get(sessionId) ?? [];
        if (!failures.some((failure) => failure.name === name)) {
            failures.push({ name, sessionId, reason });
        }
        this._sessionFailures.set(sessionId, failures);
        // Store first, then drop the oldest, so a new session cannot exceed the cap.
        while (this._sessionFailures.size > MAX_SESSION_FAILURES) {
            const oldest = this._sessionFailures.keys().next();
            if (oldest.done) break;
            this._sessionFailures.delete(oldest.value);
        }
    }

    /** The session activators that failed in this workspace. */
    sessionFailures(): ExtensionSessionFailure[] {
        return [...this._sessionFailures.values()].flat();
    }

    /**
     * Forget a session's failures.
     *
     * Called when the session ends: its diagnosis no longer describes
     * anything the user can act on, and keeping it would age the list out of
     * relevance while it still occupies a slot.
     */
    private clearSessionFailures(sessionId: string): void {
        this._sessionFailures.delete(sessionId);
    }

    dispose(): Promise<void> {
        this.disposal.promise ??= disposeOwned(this._disposers);
        return this.disposal.promise;
    }

    toolsWithSource(): NonNullable<WorkspaceContribution["tools"]> {
        return [...this._toolsWithSource];
    }

    toolCandidates(): ExtensionToolCandidateWithSource[] {
        return [...this._toolCandidates];
    }

    systemPromptContributors(): SystemPromptContributor[] {
        return [...this._systemPromptContributors];
    }

    contextHooks(): { builtins: ContextHook[]; external: ContextHook[] } {
        return {
            builtins: [...this._contextHooks.builtins],
            external: [...this._contextHooks.external],
        };
    }

    toolCallHooks(): ToolCallHook[] {
        return [...this._toolCallHooks];
    }

    addRunScopedToolResultHooks(hooks: ToolResultHookBuckets["runScopedBuiltins"]): void {
        this._toolResultHooks.runScopedBuiltins = hooks;
    }

    toolResultHooks(): ToolResultHookBuckets {
        return {
            builtins: [...this._toolResultHooks.builtins],
            external: [...this._toolResultHooks.external],
            ...(this._toolResultHooks.runScopedBuiltins
                ? { runScopedBuiltins: this._toolResultHooks.runScopedBuiltins }
                : {}),
        };
    }

    /** Extension-contributed shell allow-rules, deduped. Merged after the
     *  user's `commandPermissions.allow` by the workspace's permission thunk. */
    commandPermissionRules(): string[] {
        return Array.from(new Set(this._commandPermissionRules));
    }
}

/**
 * Invoke all workspace activators on `registry` and merge their contributions
 * into a frozen per-workspace `WorkspaceExtensionSet`.
 *
 * `systemPromptContributors()` order: builtin activator contributors first,
 * then process-level external contributors. Builtin `tool_result` hooks merge
 * into the `builtins` bucket so `SessionRegistry` only needs the
 * `WorkspaceExtensionSet` to wire all harness hooks.
 */
export async function activateExtensions(
    registry: ExtensionRegistry | undefined,
    ctx: { readonly cwd: string; readonly isIm?: boolean },
): Promise<Readonly<WorkspaceExtensionSet>> {
    const set = new WorkspaceExtensionSet();
    const isIm = ctx.isIm ?? false;

    // 1. Workspace activators run FIRST so builtin contributors (e.g. git-context
    //    guidance) appear before process-level external contributors in the final
    //    systemPrompt.  Each activator may perform async I/O, decide based on
    //    ctx.cwd, and return undefined ("no contribution this workspace").
    if (registry) {
        for (const entry of registry.workspaceActivators()) {
            try {
                if (isIm && entry.skipOnIm) {
                    set.recordActivation(entry.extName, undefined, undefined, "imWorkspace");
                    continue;
                }
                const result = await entry.activator({
                    cwd: ctx.cwd,
                    isIm,
                    config: entry.config ?? Object.freeze({}),
                });
                set.recordActivation(entry.extName, result);
                if (result !== undefined) {
                    set.addContribution(entry.source, result, entry.extName, entry.config);
                }
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                set.recordActivation(entry.extName, undefined, reason);
                log.error(`workspace activator "${entry.extName}" failed: ${reason}`);
            }
        }
    }

    // 2. Process-level contributions from the registry: tools, systemPrompt,
    //    and hooks registered by extensions (via createExtensionApi) at
    //    process startup. Builtins register their process-level hooks the
    //    same way (source: "builtin") — see registerBuiltinExtensions.
    if (registry) {
        // systemPrompt: external contributors only — builtins use activators
        for (const c of registry.systemPromptContributors()) {
            set.addContribution("external", { systemPrompt: c });
        }
        // tools
        const tws = registry.toolsWithSource();
        if (tws.length > 0) {
            set.addContribution("external", { tools: tws });
        }
        const candidates = registry.toolCandidates();
        if (candidates.length > 0) {
            set.addContribution("external", { toolCandidates: candidates });
        }
        for (const entry of registry.sessionActivators()) set.addSessionActivator(entry);
        // context hooks from process-level registry (builtins + external)
        for (const h of registry.contextHooks().builtins) {
            set.addContribution("builtin", { contextHooks: [h] });
        }
        for (const h of registry.contextHooks().external) {
            set.addContribution("external", { contextHooks: [h] });
        }
        // tool_call hooks (not bucketed by source on the registry today)
        const toolCallHooks = registry.toolCallHooks();
        if (toolCallHooks.length > 0) {
            set.addContribution("external", { toolCallHooks });
        }
        // tool_result hooks from process-level registry (builtins + external)
        const resultHooks = registry.toolResultHooks();
        set.addRunScopedToolResultHooks(resultHooks.runScopedBuiltins);
        for (const h of resultHooks.builtins) {
            set.addContribution("builtin", { toolResultHooks: [h] });
        }
        for (const h of resultHooks.external) {
            set.addContribution("external", { toolResultHooks: [h] });
        }
    }

    return Object.freeze(set);
}
