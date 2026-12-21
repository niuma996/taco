import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
    CommandEvaluation,
    CommandPermissionConfig,
    CommandPermissionDecision,
    CommandPermissionDenialReason,
    CommandPermissionRequest,
    CommandPermissionRule,
    CommandPermissionScope,
    SandboxBackend,
} from "@taco-ai/protocol";
import { asSessionId, asToolCallId } from "@taco-ai/protocol";
import type { ImCommandPolicy } from "../channels/imWorkspacePolicy.ts";
import type { CommandDecisionReviewer, SandboxReviewContext } from "./commandDecisionReviewer.ts";
import {
    type CommandEvaluationContext,
    evaluateCommand,
    evaluateCommandForImWorkspace,
    evaluateReadOnlyCommand,
} from "./commandPolicy.ts";
import type { ShellLanguage } from "./shellParser.ts";

interface PendingRequest {
    request: CommandPermissionRequest;
    resolve: (decision: CommandPermissionDecision) => void;
    timer: ReturnType<typeof setTimeout> | undefined;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

export interface PermissionBrokerOptions {
    requestTimeoutMs?: number;
    /** Resolves the root display context for a session — routes subagent
     * permission prompts to the root agent tool card. Absent (tests): broker
     * falls back to { sessionId, undefined } so main-session behaviour holds. */
    resolveDisplayContext?: (
        sessionId: string,
    ) => Promise<{ displaySessionId: string; displayToolCallId: string | undefined }>;
    /** Resolved IM command policy for this workspace. Absent = non-IM, use the
     *  global evaluator. Thunk to match the existing globalConfig style. */
    imCommandPolicy?: () => ImCommandPolicy | undefined;
    /** Isolate mode: do not inherit any session/global rules.
     *  Only commands accepted by the isolated read-only evaluator may run.
     *  Used by read-only subagents (e.g. explorer) so that a user's
     *  root-session allowlist cannot leak into the child's shell execution. */
    readOnly?: boolean;
    /** Dynamic per-turn read-only guard (e.g. unattended bot turn with `read-only` policy). */
    isReadOnlyTurn?: () => boolean;
    /** True during non-interactive/unattended turns (including `queue-approval` work turns). */
    isUnattendedTurn?: () => boolean;
    /** Force an interactive `ask` (never auto-allow) for commands matching sensitive paths. */
    shouldForceAsk?: (command: string) => boolean;
    /**
     * The directories a shell command may `cd` into.
     *
     * A thunk, not a value: the set grows with the workspace's associated
     * directories, which the user can change while a session is live. A
     * captured list would keep refusing a `cd` into a directory the user
     * has since associated (or allow one they have since detached).
     *
     * This is the ONLY thing an association widens. The command itself is
     * still evaluated against the allow/deny rules, so an associated
     * directory does not make a mutating command auto-allowed.
     */
    commandContext?: () => Pick<CommandEvaluationContext, "cwd" | "allowedRoots">;
    /** False when no client can answer a prompt (IM with no desktop connected);
     *  an ask then denies at once instead of blocking the turn until timeout. */
    hasApprover?: () => boolean;
    /**
     * True for an IM conversation. Every ask is refused there with
     * `im_channel` instead of waiting on the desktop: the person on the
     * channel has no approval UI, and the desktop user is usually not
     * watching, so a prompt only stalls the conversation until it times out.
     */
    /**
     * Refuse interactive command approvals instead of waiting for a UI prompt.
     * Pass a thunk when refusal varies per turn (e.g. IM vs unattended bot turns).
     * Returning `true` uses `"im_channel"`; returning a specific denial reason
     * (e.g. `"unattended_bot"`) surfaces that exact reason to tools and UI.
     */
    refuseApprovals?: boolean | (() => boolean | CommandPermissionDenialReason | undefined);
    /**
     * Optional LLM reviewer invoked in `auto` mode when static analysis yields
     * `ask` (except user deny rules, privilege escapes, sensitive paths, and
     * read-only contexts).
     */
    commandDecisionReviewer?: CommandDecisionReviewer;
    /** Optional live OS sandbox status supplied to `commandDecisionReviewer`. */
    resolveSandboxContext?: () => Promise<SandboxReviewContext | undefined>;
}

export class PermissionBroker extends EventEmitter {
    private readonly sessionRules = new Map<string, CommandPermissionRule[]>();
    private readonly pending = new Map<string, PendingRequest>();
    private requestTimeoutMs: number;
    private readonly resolveDisplayContext?: PermissionBrokerOptions["resolveDisplayContext"];
    private readonly imCommandPolicy?: PermissionBrokerOptions["imCommandPolicy"];
    private readonly readOnly: boolean;
    private readonly isReadOnlyTurn?: () => boolean;
    private readonly isUnattendedTurn?: () => boolean;
    private readonly shouldForceAsk?: (command: string) => boolean;
    private readonly commandContext: PermissionBrokerOptions["commandContext"];
    private readonly hasApprover: () => boolean;
    private readonly resolveRefusalReason: () => CommandPermissionDenialReason | undefined;
    private readonly commandDecisionReviewer?: CommandDecisionReviewer;
    private readonly resolveSandboxContext?: PermissionBrokerOptions["resolveSandboxContext"];

    constructor(
        private readonly globalConfig: () => CommandPermissionConfig,
        options?: PermissionBrokerOptions,
    ) {
        super();
        this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.resolveDisplayContext = options?.resolveDisplayContext;
        this.imCommandPolicy = options?.imCommandPolicy;
        this.readOnly = options?.readOnly ?? false;
        this.isReadOnlyTurn = options?.isReadOnlyTurn;
        this.isUnattendedTurn = options?.isUnattendedTurn;
        this.shouldForceAsk = options?.shouldForceAsk;
        this.commandContext = options?.commandContext;
        this.hasApprover = options?.hasApprover ?? (() => true);
        this.commandDecisionReviewer = options?.commandDecisionReviewer;
        this.resolveSandboxContext = options?.resolveSandboxContext;
        const refuse = options?.refuseApprovals ?? false;
        this.resolveRefusalReason =
            typeof refuse === "function"
                ? () => {
                      const verdict = refuse();
                      if (verdict === true) return "im_channel";
                      if (typeof verdict === "string") return verdict;
                      return undefined;
                  }
                : () => (refuse ? "im_channel" : undefined);
    }

    async evaluateAndRequest(args: {
        sessionId: string;
        toolCallId: string;
        command: string;
        cwd?: string;
        language?: ShellLanguage;
        signal?: AbortSignal;
    }): Promise<CommandPermissionDecision> {
        const config = this.globalConfig();

        // Resolve display context — where the UI should surface this prompt.
        // Main-session: { sessionId, undefined }. Subagent: { rootSid, rootAgentTcid }.
        // The no-resolver branch must not await: the pending request is
        // registered before the first await, so a same-tick
        // cleanupSession()/cleanupAll() can still abort it. Resolver
        // failure falls back to the main-session shape.
        const resolver = this.resolveDisplayContext;
        const display = resolver
            ? await resolver(args.sessionId).catch(() => undefined)
            : undefined;
        const displaySessionId = display?.displaySessionId ?? args.sessionId;
        const displayToolCallId = display?.displayToolCallId;

        // Inherit rules from the display session (root) when the caller is a
        // subagent — so an approval stored against the root survives across
        // child respawns.
        const ownRules = this.sessionRules.get(args.sessionId) ?? [];
        const inheritedRules =
            displaySessionId !== args.sessionId
                ? (this.sessionRules.get(displaySessionId) ?? [])
                : [];
        const effectiveReadOnly = this.readOnly || this.isReadOnlyTurn?.() === true;
        const sessionApprovedCommands = effectiveReadOnly ? [] : [...ownRules, ...inheritedRules];
        // readOnly: drop every rule source so a user's allowlist cannot leak
        // into read-only subagents or unattended read-only bot turns.
        const allow = effectiveReadOnly
            ? []
            : [...(config.allow ?? []), ...sessionApprovedCommands];
        const baseConfig = { ...config, allow };
        const imPolicy = this.imCommandPolicy?.();
        const context = {
            ...this.commandContext?.(),
            ...(this.resolveRefusalReason() !== undefined ? { allowPathGlobs: false } : {}),
            ...(args.cwd ? { cwd: args.cwd } : {}),
            ...(args.language ? { language: args.language } : {}),
        };
        const rawEvaluation = effectiveReadOnly
            ? evaluateReadOnlyCommand(args.command, context)
            : imPolicy
              ? evaluateCommandForImWorkspace(args.command, baseConfig, imPolicy, context)
              : evaluateCommand(args.command, baseConfig, context);
        const effectiveMode = imPolicy ? imPolicy.mode : baseConfig.mode;
        // Sensitive-path guardrail: in `auto` mode, never silently auto-allow a command
        // that references a protected credential/config path (`taco.json`, `channels/`).
        // `full` mode intentionally permits commands unless blocked by user deny or privilegeEscape.
        const isSensitivePath = this.shouldForceAsk?.(args.command) === true;
        let evaluation: CommandEvaluation =
            rawEvaluation.behavior === "allow" && effectiveMode !== "full" && isSensitivePath
                ? {
                      ...rawEvaluation,
                      behavior: "ask",
                      reason: "command references a protected Taco configuration or credential path",
                      persistentAllowed: false,
                  }
                : rawEvaluation;
        const isUserDenyRule = evaluation.matchedList === "deny" && evaluation.source === "rule";
        if (
            !effectiveReadOnly &&
            !isSensitivePath &&
            !isUserDenyRule &&
            !args.signal?.aborted &&
            effectiveMode === "auto" &&
            evaluation.behavior === "ask"
        ) {
            evaluation = await this.maybeReviewWithModel({
                args,
                evaluation,
                globalConfig: config,
                sessionApprovedCommands,
                imPolicy,
                context,
            });
        }
        if (args.signal?.aborted) {
            return {
                approved: false,
                scope: "once",
                evaluation,
                denialReason: "aborted",
            };
        }
        // readOnly: an "ask" (needs UI approval) degrades to deny immediately.
        if (effectiveReadOnly) {
            return {
                approved: evaluation.behavior === "allow",
                scope: "once",
                evaluation,
            };
        }
        if (evaluation.behavior !== "ask") {
            return { approved: evaluation.behavior === "allow", scope: "once", evaluation };
        }
        const unanswerable = this.unanswerableReason();
        if (unanswerable) {
            return { approved: false, scope: "once", evaluation, denialReason: unanswerable };
        }

        const request: CommandPermissionRequest = {
            requestId: randomUUID(),
            sessionId: asSessionId(args.sessionId),
            toolCallId: asToolCallId(args.toolCallId),
            command: args.command,
            evaluation,
            kind: "command",
            displaySessionId: asSessionId(displaySessionId),
            displayToolCallId:
                displayToolCallId === undefined ? undefined : asToolCallId(displayToolCallId),
        };
        return await this.awaitDecision(request, args.signal);
    }

    /**
     * Request approval for a global-config change.
     *
     * Unlike a shell command there is nothing to evaluate against the
     * allow/deny rules — a config patch is not a command, and the rules
     * describe command text. So this asks unconditionally: the user sees the
     * fields being changed and decides.
     *
     * Scope is deliberately "once" only. Persisting an approval would mean
     * storing a config patch as a reusable rule, and the next patch would
     * differ in the fields it touches — a stored match on "any
     * commandPermissions change" is exactly the kind of blanket grant that
     * lets a later turn widen its own permissions.
     */
    async requestConfigApproval(args: {
        sessionId: string;
        toolCallId: string;
        /** Config fields the patch touches — shown on the approval prompt. */
        fields: readonly string[];
        signal?: AbortSignal;
    }): Promise<CommandPermissionDecision> {
        const evaluation: CommandEvaluation = {
            behavior: "ask",
            risk: "workspaceWrite",
            reason: "changes the global taco configuration",
            // Not persistable — see the method doc.
            persistentAllowed: false,
        };
        const unanswerable = this.unanswerableReason();
        if (unanswerable) {
            return { approved: false, scope: "once", evaluation, denialReason: unanswerable };
        }

        // Same display-context resolution as the command path, so a
        // subagent's request lands on the root agent's tool card. Stay
        // synchronous without a resolver — same reason as above.
        const resolver = this.resolveDisplayContext;
        const display = resolver
            ? await resolver(args.sessionId).catch(() => undefined)
            : undefined;
        const displaySessionId = display?.displaySessionId ?? args.sessionId;
        const displayToolCallId = display?.displayToolCallId;

        const request: CommandPermissionRequest = {
            requestId: randomUUID(),
            sessionId: asSessionId(args.sessionId),
            toolCallId: asToolCallId(args.toolCallId),
            command: `config: ${args.fields.join(", ")}`,
            evaluation,
            kind: "config",
            configFields: args.fields,
            displaySessionId: asSessionId(displaySessionId),
            displayToolCallId:
                displayToolCallId === undefined ? undefined : asToolCallId(displayToolCallId),
        };
        return await this.awaitDecision(request, args.signal);
    }

    /**
     * Request approval for a write outside the plan document while plan mode
     * is active.
     *
     * Plan mode is read-only except for the plan document; this is the single
     * escape hatch. The model proposes the path, the user decides — the same
     * trust boundary as a shell command, and the reason the gate must not
     * accept the model's own claim that the user asked for it.
     *
     * Scope is "once" only: `persistentAllowed: false` keeps resolve() from
     * storing a reusable rule, and the gate remembers the path for the
     * lifetime of this plan-mode session instead.
     */
    async requestPlanWriteApproval(args: {
        sessionId: string;
        toolCallId: string;
        /** Absolute path the tool is trying to write. */
        writePath: string;
        signal?: AbortSignal;
        /** Optional custom reason for non-plan write approval requests. */
        reason?: string;
        /** Approval kind presented to the UI (defaults to `"planWrite"`). */
        kind?: "planWrite" | "unattendedWrite";
    }): Promise<CommandPermissionDecision> {
        const evaluation: CommandEvaluation = {
            behavior: "ask",
            risk: "workspaceWrite",
            reason: args.reason ?? "plan mode allows only the plan document to be written",
            persistentAllowed: false,
        };
        // A read-only subagent or unattended read-only turn has no write escape hatch.
        if (this.readOnly || this.isReadOnlyTurn?.() === true) {
            return { approved: false, scope: "once", evaluation };
        }
        const unanswerable = this.unanswerableReason();
        if (unanswerable) {
            return { approved: false, scope: "once", evaluation, denialReason: unanswerable };
        }

        // Same display-context resolution as the command path, so a subagent's
        // request lands on the root agent's tool card.
        const resolver = this.resolveDisplayContext;
        const display = resolver
            ? await resolver(args.sessionId).catch(() => undefined)
            : undefined;
        const displaySessionId = display?.displaySessionId ?? args.sessionId;
        const displayToolCallId = display?.displayToolCallId;

        const requestKind = args.kind ?? "planWrite";
        const request: CommandPermissionRequest = {
            requestId: randomUUID(),
            sessionId: asSessionId(args.sessionId),
            toolCallId: asToolCallId(args.toolCallId),
            command: `${requestKind === "unattendedWrite" ? "unattended write" : "plan write"}: ${args.writePath}`,
            evaluation,
            kind: requestKind,
            writePath: args.writePath,
            displaySessionId: asSessionId(displaySessionId),
            displayToolCallId:
                displayToolCallId === undefined ? undefined : asToolCallId(displayToolCallId),
        };
        return await this.awaitDecision(request, args.signal);
    }

    /**
     * Request a one-time unsandboxed retry after a command likely failed due to
     * OS command sandbox restrictions. Scope is always `"once"` and never
     * persists a reusable rule.
     */
    async requestSandboxBypassApproval(args: {
        sessionId: string;
        toolCallId: string;
        command: string;
        backend?: SandboxBackend;
        reason?: string;
        signal?: AbortSignal;
    }): Promise<CommandPermissionDecision> {
        const backendLabel = args.backend && args.backend !== "none" ? ` (${args.backend})` : "";
        const evaluation: CommandEvaluation = {
            behavior: "ask",
            risk: "destructive",
            reason:
                args.reason ??
                `command failed under OS command sandbox${backendLabel}; requesting one-time unsandboxed retry`,
            persistentAllowed: false,
        };
        if (this.readOnly || this.isReadOnlyTurn?.() === true) {
            return { approved: false, scope: "once", evaluation };
        }
        if (this.isUnattendedTurn?.() === true) {
            return {
                approved: false,
                scope: "once",
                evaluation,
                denialReason: "unattended_bot",
            };
        }
        const unanswerable = this.unanswerableReason();
        if (unanswerable) {
            return { approved: false, scope: "once", evaluation, denialReason: unanswerable };
        }
        const resolver = this.resolveDisplayContext;
        const display = resolver
            ? await resolver(args.sessionId).catch(() => undefined)
            : undefined;
        const displaySessionId = display?.displaySessionId ?? args.sessionId;
        const displayToolCallId = display?.displayToolCallId;
        const request: CommandPermissionRequest = {
            requestId: randomUUID(),
            sessionId: asSessionId(args.sessionId),
            toolCallId: asToolCallId(args.toolCallId),
            command: args.command,
            evaluation,
            kind: "sandboxBypass",
            displaySessionId: asSessionId(displaySessionId),
            displayToolCallId:
                displayToolCallId === undefined ? undefined : asToolCallId(displayToolCallId),
        };
        return await this.awaitDecision(request, args.signal);
    }

    /**
     * Why an ask cannot be put to anyone, or undefined when it can. Channel or
     * unattended refusals take precedence over desktop connectivity.
     */
    private unanswerableReason(): CommandPermissionDenialReason | undefined {
        const refused = this.resolveRefusalReason();
        if (refused) return refused;
        if (!this.hasApprover()) return "no_approver";
        return undefined;
    }

    /**
     * Park a request until the user answers, the abort signal fires, or the
     * timeout elapses. Once published, every settle path funnels through `finish` so the UI
     * also learns about a non-user outcome.
     */
    private awaitDecision(
        request: CommandPermissionRequest,
        signal: AbortSignal | undefined,
    ): Promise<CommandPermissionDecision> {
        return new Promise<CommandPermissionDecision>((resolve) => {
            if (signal?.aborted) {
                resolve({
                    approved: false,
                    scope: "once",
                    evaluation: request.evaluation,
                    denialReason: "aborted",
                });
                return;
            }
            const finish = (decision: CommandPermissionDecision) => {
                if (timer) clearTimeout(timer);
                this.pending.delete(request.requestId);
                signal?.removeEventListener("abort", onAbort);
                resolve(decision);
                this.emit("resolved", { request, decision });
            };
            const onAbort = () =>
                finish({
                    approved: false,
                    scope: "once",
                    evaluation: request.evaluation,
                    denialReason: "aborted",
                });
            const timer = setTimeout(() => {
                finish({
                    approved: false,
                    scope: "once",
                    evaluation: request.evaluation,
                    denialReason: "timeout",
                });
            }, this.requestTimeoutMs);
            this.pending.set(request.requestId, { request, resolve: finish, timer });
            signal?.addEventListener("abort", onAbort, { once: true });
            this.emit("requested", request);
        });
    }

    resolve(
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ): CommandPermissionDecision | undefined {
        const pending = this.pending.get(requestId);
        if (!pending) return undefined;
        if (
            approved &&
            (pending.request.evaluation.matchedList === "deny" ||
                pending.request.evaluation.persistentAllowed === false)
        )
            scope = "once";
        const decision: CommandPermissionDecision = {
            approved,
            scope,
            evaluation: pending.request.evaluation,
            ...(approved ? {} : { denialReason: "user_denied" as const }),
        };
        if (approved && scope === "session" && pending.request.evaluation.matchedList !== "deny") {
            // Store the rule against the display session (root) so any future
            // subagent respawn inherits it. When the caller is the root itself,
            // displaySessionId === sessionId and this is a no-op.
            const target = pending.request.displaySessionId ?? pending.request.sessionId;
            const rules = this.sessionRules.get(target) ?? [];
            this.sessionRules.set(target, [...rules, pending.request.command]);
        }
        pending.resolve(decision);
        return decision;
    }

    /** Like resolve() but tags the rejection as system-initiated, not user-initiated. */
    private rejectAsAborted(requestId: string): void {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        const decision: CommandPermissionDecision = {
            approved: false,
            scope: "once",
            evaluation: pending.request.evaluation,
            denialReason: "aborted",
        };
        pending.resolve(decision);
    }

    getRequest(requestId: string): CommandPermissionRequest | undefined {
        return this.pending.get(requestId)?.request;
    }

    /** Pending approvals owned by this session or displayed on its root tool cards. */
    pendingForSession(sessionId: string): CommandPermissionRequest[] {
        return [...this.pending.values()]
            .filter(
                ({ request }) =>
                    request.sessionId === sessionId || request.displaySessionId === sessionId,
            )
            .map(({ request }) => structuredClone(request));
    }

    private async maybeReviewWithModel(params: {
        args: {
            sessionId: string;
            command: string;
            signal?: AbortSignal;
        };
        evaluation: CommandEvaluation;
        globalConfig: CommandPermissionConfig;
        sessionApprovedCommands: readonly CommandPermissionRule[];
        imPolicy: ImCommandPolicy | undefined;
        context: {
            cwd?: string;
            allowedRoots?: readonly string[];
            language?: ShellLanguage;
        };
    }): Promise<CommandEvaluation> {
        if (!this.commandDecisionReviewer) return params.evaluation;
        const { args, evaluation, globalConfig, sessionApprovedCommands, imPolicy, context } =
            params;
        const allowedRoots = Array.from(
            new Set([...(context.allowedRoots ?? []), ...(globalConfig.allowedDirectories ?? [])]),
        );
        const sandbox = this.resolveSandboxContext
            ? await this.resolveSandboxContext().catch(() => undefined)
            : undefined;
        const verdict = await this.commandDecisionReviewer({
            command: args.command,
            cwd: context.cwd,
            allowedRoots,
            language: context.language,
            evaluation,
            config: imPolicy
                ? {
                      ...globalConfig,
                      mode: imPolicy.mode,
                      allow: [...(globalConfig.allow ?? []), ...(imPolicy.allow ?? [])],
                      deny: [...(globalConfig.deny ?? []), ...(imPolicy.deny ?? [])],
                  }
                : globalConfig,
            sessionApprovedCommands,
            isImChannel: imPolicy !== undefined,
            ...(sandbox ? { sandbox } : {}),
            sessionId: args.sessionId,
            signal: args.signal,
        });
        if (verdict?.decision !== "allow") return evaluation;
        return {
            ...evaluation,
            behavior: "allow",
            source: "model",
            reason: `approved by ${verdict.model}: ${verdict.reason}`,
            matchedList: undefined,
            matchedRule: undefined,
            persistentAllowed: false,
        };
    }

    /** Reject all pending requests for a session and remove its in-memory rules. */
    cleanupSession(sessionId: string): void {
        this.sessionRules.delete(sessionId);
        for (const requestId of [...this.pending.keys()]) {
            const pending = this.pending.get(requestId);
            if (pending?.request.sessionId === sessionId) {
                this.rejectAsAborted(requestId);
            }
        }
    }

    /** Reject every pending request — used when a workspace is disposed. */
    cleanupAll(): void {
        for (const requestId of [...this.pending.keys()]) {
            this.rejectAsAborted(requestId);
        }
    }
}
