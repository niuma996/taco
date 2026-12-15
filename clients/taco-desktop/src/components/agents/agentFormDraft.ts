import type {
    AcpAgentConfig,
    AcpPermissionProfile,
    AgentRuntime,
    AgentScope,
    ClaudeCodePermissionMode,
    CodexAgentConfig,
    CodexApprovalPolicy,
    CodexSandboxMode,
    EditableLayerRef,
} from "@taco-ai/protocol";

/** What the form produces; the pane adds `previousAgentType`. */
export interface AgentFormValue {
    /** The layer the definition lives in; the associated variant pins its directory. */
    layer: EditableLayerRef;
    agentType: string;
    description: string;
    whenToUse?: string;
    runtime: AgentRuntime;
    maxTurns: number;
    /** Wall-clock budget for a background spawn, in minutes. Unset = derived. */
    timeoutMinutes?: number;
    systemPrompt: string;
    tools?: string[];
    permissionMode?: ClaudeCodePermissionMode;
    /** `claude-code` only: the directory it runs in. */
    cwd?: string;
    /** `codex` only: SDK engine settings. */
    codex?: CodexAgentConfig;
    /** `acp` only: which command to spawn and how to reach it. */
    acp?: AcpAgentConfig;
}

export interface AgentFormDraft {
    scope: AgentScope;
    agentType: string;
    description: string;
    whenToUse: string;
    maxTurns: string;
    timeoutMinutes: string;
    systemPrompt: string;
    noRolePrompt: boolean;
    tools: string;
    permissionMode: ClaudeCodePermissionMode;
    cwd: string;
    codexCwd: string;
    codexModel: string;
    codexSandbox: CodexSandboxMode;
    codexApprovalPolicy: CodexApprovalPolicy;
    acpCommand: string;
    /** One argument per line. */
    acpArgs: string;
    /** KEY=VALUE, one per line. */
    acpEnv: string;
    acpCwd: string;
    acpModel: string;
    acpPermissions: AcpPermissionProfile;
    /** `associated` only: the granted directory the definition lives in. */
    dir: string;
}

/** Codex retains the schema's turn budget even though its adapter uses SDK turns. */
export function defaultMaxTurns(): number {
    return 100;
}

export function agentFormDefaults(
    existing: AgentFormValue | undefined,
    fixedScope: AgentScope | undefined,
    cwdChoices: ReadonlyArray<string>,
    associatedDirs: ReadonlyArray<string> = [],
): AgentFormDraft {
    return {
        scope: existing?.layer.layer ?? fixedScope ?? "global",
        agentType: existing?.agentType ?? "",
        description: existing?.description ?? "",
        whenToUse: existing?.whenToUse ?? "",
        maxTurns: String(existing?.maxTurns ?? defaultMaxTurns()),
        timeoutMinutes:
            existing?.timeoutMinutes === undefined ? "" : String(existing.timeoutMinutes),
        systemPrompt: existing?.systemPrompt ?? "",
        // A new definition requires an explicit choice to omit its role body.
        noRolePrompt: existing !== undefined && existing.systemPrompt.trim() === "",
        tools: existing?.tools?.join(", ") ?? "",
        permissionMode: existing?.permissionMode ?? "auto",
        cwd: existing?.cwd ?? cwdChoices[0] ?? "",
        codexCwd: existing?.codex?.cwd ?? cwdChoices[0] ?? "",
        codexModel: existing?.codex?.model ?? "",
        codexSandbox: existing?.codex?.sandbox ?? "read-only",
        codexApprovalPolicy: existing?.codex?.approvalPolicy ?? "never",
        acpCommand: existing?.acp?.command ?? "",
        acpArgs: existing?.acp?.args?.join("\n") ?? "",
        acpEnv: Object.entries(existing?.acp?.env ?? {})
            .map(([key, value]) => `${key}=${value}`)
            .join("\n"),
        acpCwd: existing?.acp?.cwd ?? cwdChoices[0] ?? "",
        acpModel: existing?.acp?.model ?? "",
        acpPermissions: existing?.acp?.permissions ?? "read-only",
        // A granted associated directory: the one the definition already
        // lives in, else the first the user granted.
        dir:
            existing?.layer.layer === "associated"
                ? existing.layer.associatedDir
                : (associatedDirs[0] ?? ""),
    };
}

/** Empty tools select Claude Code's full preset, rather than an empty whitelist. */
export function parseAgentTools(raw: string): string[] | undefined {
    const names = raw.split(/[\s,]+/).filter(Boolean);
    return names.length > 0 ? names : undefined;
}

/** One argument per line; empty lines are dropped, quoting is left to the user. */
function parseAcpArgs(raw: string): string[] | undefined {
    const args = raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    return args.length > 0 ? args : undefined;
}

/** KEY=VALUE per line. Lines without `=` are rejected by form validation before this runs. */
function parseAcpEnv(raw: string): Record<string, string> | undefined {
    const env: Record<string, string> = {};
    for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        const eq = trimmed.indexOf("=");
        env[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
    return Object.keys(env).length > 0 ? env : undefined;
}

/** Whether every non-empty line carries KEY=VALUE with a non-empty key. */
export function isValidAcpEnv(raw: string): boolean {
    return raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .every((line) => line.indexOf("=") > 0);
}

/** Keep raw text until validation: coercion alone accepts 01, 1.0 and exponents. */
export function isExactAgentInteger(raw: string, max: number): boolean {
    const text = raw.trim();
    const value = Number(text);
    return Number.isInteger(value) && value >= 1 && value <= max && String(value) === text;
}

/** Convert a validated draft, retaining each runtime's empty/omitted wire semantics. */
export function agentDraftToValue(
    draft: AgentFormDraft,
    runtime: AgentRuntime,
    existing: AgentFormValue | undefined,
): AgentFormValue {
    const timeout = draft.timeoutMinutes.trim();
    const layer: EditableLayerRef =
        // An acp definition names an arbitrary command, so it lives only in
        // the global scope regardless of what the (hidden) selector holds.
        runtime === "acp"
            ? { layer: "global" }
            : draft.scope === "associated"
              ? { layer: "associated", associatedDir: draft.dir }
              : { layer: draft.scope };
    return {
        layer,
        agentType: draft.agentType.trim(),
        description: draft.description.trim(),
        whenToUse: draft.whenToUse.trim() || undefined,
        runtime,
        maxTurns: Number(draft.maxTurns.trim()),
        ...(timeout !== "" ? { timeoutMinutes: Number(timeout) } : {}),
        systemPrompt: draft.noRolePrompt ? "" : draft.systemPrompt,
        ...(runtime === "claude-code"
            ? {
                  tools: parseAgentTools(draft.tools),
                  permissionMode: draft.permissionMode,
                  ...(draft.cwd !== "" ? { cwd: draft.cwd } : {}),
              }
            : {}),
        ...(runtime === "codex"
            ? {
                  // There is no Codex tool picker; preserve the whitelist verbatim.
                  ...(existing?.tools !== undefined ? { tools: existing.tools } : {}),
                  codex: {
                      ...(draft.codexCwd !== "" ? { cwd: draft.codexCwd } : {}),
                      ...(draft.codexModel.trim() !== "" ? { model: draft.codexModel.trim() } : {}),
                      sandbox: draft.codexSandbox,
                      approvalPolicy: draft.codexApprovalPolicy,
                  },
              }
            : {}),
        ...(runtime === "acp"
            ? {
                  acp: {
                      command: draft.acpCommand.trim(),
                      ...(parseAcpArgs(draft.acpArgs) !== undefined
                          ? { args: parseAcpArgs(draft.acpArgs) }
                          : {}),
                      ...(parseAcpEnv(draft.acpEnv) !== undefined
                          ? { env: parseAcpEnv(draft.acpEnv) }
                          : {}),
                      ...(draft.acpCwd !== "" ? { cwd: draft.acpCwd } : {}),
                      ...(draft.acpModel.trim() !== "" ? { model: draft.acpModel.trim() } : {}),
                      permissions: draft.acpPermissions,
                      // The form has no MCP editor; preserve servers verbatim.
                      ...(existing?.acp?.mcpServers !== undefined
                          ? { mcpServers: existing.acp.mcpServers }
                          : {}),
                  },
              }
            : {}),
    };
}
