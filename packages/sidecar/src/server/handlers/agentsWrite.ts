/**
 * Write/delete agent definitions in the two directories the editor owns:
 * `$TACO_HOME/agents` (scope `global`) and `<workspace>/.taco/agents` (scope
 * `workspace`).
 *
 * The UI's agent editor writes through `agents.write` / `agents.delete`.
 * `~/.claude/agents` and `~/.pi/agents` are files the user manages by hand,
 * and builtin agents ship with the package. The writable boundary is the
 * `filePath` the loader recorded, not the name in the request, so a user
 * definition that shadows a builtin elsewhere stays read-only here.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
    AGENT_TOOL_NAME_PATTERN,
    AGENT_TYPE_PATTERN,
    type AgentScope,
    type AgentsWriteParams,
    ErrorCodes,
} from "@taco-ai/protocol";
import { loadAgentDir, parseAgentMarkdown } from "../../agents/loadAgents.ts";
import { type AgentDefinition, DEFAULT_SUBAGENT_RUNTIME } from "../../agents/types.ts";
import { tacoHome } from "../../config/tacoHome.ts";
import { DomainError } from "../../lib/domainError.ts";
import { writeTextAtomic } from "../../store/atomicFile.ts";
import {
    type ConfigurationLayerRoot,
    editableSelection,
    resolveConfigurationLayer,
} from "../configurationLayer.ts";

export class AgentWriteError extends DomainError {
    constructor(message: string) {
        super(ErrorCodes.InvalidParams, message);
    }
}

export function userAgentsDir(): string {
    return join(tacoHome(), "agents");
}

/**
 * Where a request's scopes resolve. `workspaceDir` is the directory whose
 * `.taco/agents` the loader scans (the execution cwd); it is absent for IM
 * conversations, which have no project to hold a definition.
 */
export interface AgentScopeContext {
    readonly workspaceDir?: string;
    /** Project agent roots in runtime override order, including read-only fallback layers. */
    readonly workspaceAgentDirs?: readonly string[];
    /**
     * Associated directories that carry the `agents` grant, and the agent
     * directory each one contributes.
     *
     * `root` is the associated directory itself — the path the client names
     * in `dir` — and `dir` is its `.taco/agents`.
     */
    readonly associatedAgentDirs?: readonly { root: string; dir: string }[];
    /**
     * Directories a claude-code agent may be fixed to: the workspace's
     * execution cwd plus its associated directories, as they are at save time.
     */
    readonly allowedCwds?: readonly string[];
}

/**
 * Directory holding the definitions of one editable layer.
 *
 * `dir` names the associated root for the `associated` scope; the layer
 * directory is derived from it, so a client cannot point the writer at a
 * directory the user never granted.
 */
function agentsDirFor(scope: AgentScope, ctx: AgentScopeContext, dir?: string): string {
    if (scope === "global") return userAgentsDir();
    if (scope === "associated") {
        const entry = findAssociatedAgentDir(dir, ctx);
        if (entry === undefined) {
            throw new AgentWriteError(
                dir === undefined
                    ? "associated-scoped agents need the associated directory they live in"
                    : `not an associated directory with the agents grant: ${dir}`,
            );
        }
        return entry.dir;
    }
    if (ctx.workspaceDir === undefined) {
        throw new AgentWriteError(
            "workspace-scoped agents need a project directory; this conversation has none",
        );
    }
    return join(ctx.workspaceDir, ".taco", "agents");
}

/** The granted associated directory matching `root`, compared by resolved path. */
function findAssociatedAgentDir(
    root: string | undefined,
    ctx: AgentScopeContext,
): { root: string; dir: string } | undefined {
    if (root === undefined) return undefined;
    const target = resolve(root);
    return ctx.associatedAgentDirs?.find((entry) => resolve(entry.root) === target);
}

/** Read project definitions with the runtime's last-definition-wins priority. */
export async function readWorkspaceAgents(ctx: AgentScopeContext): Promise<AgentDefinition[]> {
    if (ctx.workspaceDir === undefined && ctx.associatedAgentDirs === undefined) return [];
    const localDir = ctx.workspaceDir === undefined ? undefined : agentsDirFor("workspace", ctx);
    const dirs = [
        // The catalog lets a later directory override an earlier one, so the
        // associated layer goes first and the workspace's own directories
        // after it — the documented workspace > associated precedence.
        // Reversed within the associated layer so the user's first-listed
        // directory wins, matching `resolveAgentDirs` and the runtime catalog.
        ...(ctx.associatedAgentDirs ?? []).map((entry) => entry.dir).reverse(),
        ...(ctx.workspaceAgentDirs ?? (localDir === undefined ? [] : [localDir])),
    ];
    const agents = new Map<string, AgentDefinition>();
    for (const dir of dirs) {
        for (const def of await loadAgentDir(dir, "user")) agents.set(def.agentType, def);
    }
    return [...agents.values()];
}

/**
 * Read the definitions of the associated layer.
 *
 * The associated directories only — the project's own definitions are a
 * different layer, and mixing them would hide which directory a definition
 * came from.
 */
export async function readAssociatedAgents(ctx: AgentScopeContext): Promise<AgentDefinition[]> {
    const agents = new Map<string, AgentDefinition>();
    // Reversed, so the user's first-listed directory wins under last-definition-
    // wins — the same winner the runtime catalog picks.
    for (const entry of [...(ctx.associatedAgentDirs ?? [])].reverse()) {
        for (const def of await loadAgentDir(entry.dir, "user")) agents.set(def.agentType, def);
    }
    return [...agents.values()];
}

/** Agent roots in winner-first order, using the same destinations as the writer. */
export function agentLayerRoots(ctx: AgentScopeContext): ConfigurationLayerRoot[] {
    const local = ctx.workspaceDir === undefined ? undefined : agentsDirFor("workspace", ctx);
    return [
        ...[...(ctx.workspaceAgentDirs ?? (local === undefined ? [] : [local]))].reverse().map(
            (path): ConfigurationLayerRoot => ({
                path,
                layer: { layer: "workspace" },
                editable: local !== undefined && resolve(path) === resolve(local),
            }),
        ),
        ...(ctx.associatedAgentDirs ?? []).map(
            (entry): ConfigurationLayerRoot => ({
                path: entry.dir,
                layer: { layer: "associated", associatedDir: entry.root },
                editable: true,
            }),
        ),
        { path: userAgentsDir(), layer: { layer: "global" }, editable: true },
    ];
}

/** Claude Code tool names (`Read`, `WebFetch`, `mcp__x__y`). */
const TOOL_NAME_PATTERN = AGENT_TOOL_NAME_PATTERN;

/** Tools the runner always blocks; persisting them would suggest they work. */
const BLOCKED_CC_TOOLS = new Set(["AskUserQuestion"]);

/** The editable scope a definition's file sits in, or undefined when the editor cannot touch it. */
export function agentScopeOf(
    def: AgentDefinition,
    ctx: AgentScopeContext = {},
): AgentScope | undefined {
    const provenance = resolveConfigurationLayer(def, agentLayerRoots(ctx));
    const layer = provenance.layer;
    return provenance.editable && layer !== undefined && layer.layer !== "builtin"
        ? layer.layer
        : undefined;
}

/** The granted associated root a definition lives in, when it lives in one. */
function associatedDirOf(def: AgentDefinition, ctx: AgentScopeContext): string | undefined {
    const layer = resolveConfigurationLayer(def, agentLayerRoots(ctx)).layer;
    return layer?.layer === "associated" ? layer.associatedDir : undefined;
}

/** True when the definition lives in a directory the editor owns. */
export function isEditableAgent(def: AgentDefinition, ctx: AgentScopeContext = {}): boolean {
    return agentScopeOf(def, ctx) !== undefined;
}

function pathFor(dir: string, agentType: string): string {
    const target = resolve(dir);
    const p = resolve(target, `${agentType}.md`);
    if (dirname(p) !== target) {
        throw new AgentWriteError(`invalid agentType: ${agentType}`);
    }
    return p;
}

function renderAgentMarkdown(p: AgentsWriteParams): string {
    // JSON-quoted scalars are valid YAML double-quoted strings, so a value with
    // a colon, quote or newline cannot break the frontmatter.
    const lines = [
        "---",
        `name: ${JSON.stringify(p.agentType)}`,
        `description: ${JSON.stringify(p.description)}`,
    ];
    if (p.whenToUse !== undefined && p.whenToUse !== "") {
        lines.push(`whenToUse: ${JSON.stringify(p.whenToUse)}`);
    }
    // The default runtime is left implicit so the file reads like any
    // hand-written agent and follows the default if it ever changes.
    if (p.runtime !== undefined && p.runtime !== DEFAULT_SUBAGENT_RUNTIME) {
        lines.push(`runtime: ${p.runtime}`);
    }
    // Claude Code settings mean nothing to the standard or codex runtimes, so
    // they are never written for them. Defaults (full preset, `auto`) stay
    // implicit too.
    if (p.runtime === "claude-code") {
        if (p.tools !== undefined && p.tools.length > 0) {
            lines.push(`tools: ${JSON.stringify(p.tools)}`);
        }
        if (p.permissionMode !== undefined && p.permissionMode !== "auto") {
            lines.push(`permissionMode: ${p.permissionMode}`);
        }
        if (p.cwd !== undefined) {
            lines.push(`cwd: ${JSON.stringify(p.cwd)}`);
        }
    }
    // Codex engine settings live in their own `codex:` block, named after the
    // SDK fields (sandbox / approvalPolicy), never Claude Code's permission
    // names. An all-default Codex definition writes no block at all.
    if (p.runtime === "codex") {
        // An empty whitelist is distinct from inheriting all tools.
        if (p.tools !== undefined) lines.push(`tools: ${JSON.stringify(p.tools)}`);
        const codexLines: string[] = [];
        if (p.codex?.cwd !== undefined) {
            codexLines.push(`  cwd: ${JSON.stringify(p.codex.cwd)}`);
        }
        if (p.codex?.model !== undefined && p.codex.model.trim() !== "") {
            codexLines.push(`  model: ${JSON.stringify(p.codex.model.trim())}`);
        }
        if (p.codex?.sandbox !== undefined) {
            codexLines.push(`  sandbox: ${JSON.stringify(p.codex.sandbox)}`);
        }
        if (p.codex?.approvalPolicy !== undefined) {
            codexLines.push(`  approvalPolicy: ${JSON.stringify(p.codex.approvalPolicy)}`);
        }
        if (codexLines.length > 0) {
            lines.push("codex:", ...codexLines);
        }
    }
    // ACP engine settings live in their own `acp:` block. The command is
    // always written — it is the whole definition. env/mcpServers serialize
    // as JSON flow values, which are valid YAML 1.2 and parse losslessly.
    if (p.runtime === "acp" && p.acp !== undefined) {
        const acpLines = [`  command: ${JSON.stringify(p.acp.command)}`];
        if (p.acp.args !== undefined && p.acp.args.length > 0) {
            acpLines.push(`  args: ${JSON.stringify(p.acp.args)}`);
        }
        if (p.acp.env !== undefined && Object.keys(p.acp.env).length > 0) {
            acpLines.push(`  env: ${JSON.stringify(p.acp.env)}`);
        }
        if (p.acp.cwd !== undefined) {
            acpLines.push(`  cwd: ${JSON.stringify(p.acp.cwd)}`);
        }
        if (p.acp.model !== undefined && p.acp.model.trim() !== "") {
            acpLines.push(`  model: ${JSON.stringify(p.acp.model.trim())}`);
        }
        if (p.acp.permissions !== undefined && p.acp.permissions !== "read-only") {
            acpLines.push(`  permissions: ${JSON.stringify(p.acp.permissions)}`);
        }
        if (p.acp.mcpServers !== undefined && p.acp.mcpServers.length > 0) {
            acpLines.push(`  mcpServers: ${JSON.stringify(p.acp.mcpServers)}`);
        }
        lines.push("acp:", ...acpLines);
    }
    lines.push(`maxTurns: ${p.maxTurns}`);
    // Only written when set: the derived default follows the turn budget, so
    // a file without it stays correct if that derivation changes.
    if (p.timeoutMinutes !== undefined) {
        lines.push(`timeoutMinutes: ${p.timeoutMinutes}`);
    }
    lines.push("---", "");
    return `${lines.join("\n")}${p.systemPrompt.trimEnd()}\n`;
}

/**
 * A claude-code agent's directory is chosen from the workspace directory and
 * its associations, so the editor never writes a path the user did not grant.
 * Compared after realpath so a symlink cannot smuggle in another tree.
 */
async function requireAllowedCwd(cwd: string, ctx: AgentScopeContext): Promise<void> {
    if (!isAbsolute(cwd)) throw new AgentWriteError(`cwd must be an absolute path (got "${cwd}")`);
    const real = await realpath(cwd).catch(() => undefined);
    if (real === undefined) throw new AgentWriteError(`cwd is not an existing directory: ${cwd}`);
    if (!(await stat(real)).isDirectory()) {
        throw new AgentWriteError(`cwd is not an existing directory: ${cwd}`);
    }
    for (const root of ctx.allowedCwds ?? []) {
        const realRoot = await realpath(root).catch(() => undefined);
        if (realRoot !== undefined && realRoot === real) return;
    }
    throw new AgentWriteError(
        `cwd must be the workspace directory or one of its associated directories: ${cwd}`,
    );
}

function requireEditable(
    def: AgentDefinition | undefined,
    agentType: string,
    ctx: AgentScopeContext,
): AgentScope {
    if (def === undefined) throw new AgentWriteError(`agent not found: ${agentType}`);
    const scope = agentScopeOf(def, ctx);
    if (scope === undefined) throw new AgentWriteError(`agent "${agentType}" is not editable`);
    return scope;
}

/**
 * Validate params and write `<agentType>.md` into the requested scope's
 * directory. The caller (the `agents.write` handler) rescans the catalog
 * afterwards via `server.reloadAgents()`.
 *
 * A local definition may shadow a global or inherited project definition
 * (the loader gives the local directory highest priority), and
 * a file already sitting in the target directory is never overwritten by a
 * create — the catalog only shows the winner, so the file system is the
 * authority on what a scope already holds.
 */
export async function writeUserAgent(
    params: AgentsWriteParams,
    currentAgents: readonly AgentDefinition[],
    ctx: AgentScopeContext = {},
): Promise<void> {
    if (!AGENT_TYPE_PATTERN.test(params.agentType)) {
        throw new AgentWriteError(
            `agentType must be lowercase kebab-case (got "${params.agentType}")`,
        );
    }
    if (!Number.isInteger(params.maxTurns) || params.maxTurns < 1) {
        throw new AgentWriteError("maxTurns must be a positive integer");
    }
    if (
        params.timeoutMinutes !== undefined &&
        (!Number.isInteger(params.timeoutMinutes) ||
            params.timeoutMinutes < 1 ||
            params.timeoutMinutes > 600)
    ) {
        throw new AgentWriteError("timeoutMinutes must be a whole number of minutes (1-600)");
    }
    if (params.tools?.some((t) => !TOOL_NAME_PATTERN.test(t))) {
        throw new AgentWriteError("tool names may contain only letters, digits, _ and -");
    }
    if (params.tools?.some((t) => BLOCKED_CC_TOOLS.has(t))) {
        throw new AgentWriteError(
            "AskUserQuestion is not available to subagents — a subagent cannot ask the user questions",
        );
    }
    // Runtime-specific fields: Claude Code settings on a codex definition
    // (and vice versa) are an author error, not something to silently drop —
    // silently dropping would let the editor show a setting that never took
    // effect. The standard runtime keeps its long-standing lenient policy
    // (Claude Code fields are ignored, never written).
    if (params.runtime === "codex") {
        if (params.permissionMode !== undefined || params.cwd !== undefined) {
            throw new AgentWriteError(
                "permissionMode and cwd are Claude Code settings and do not apply to the codex runtime — use codex.approvalPolicy and codex.cwd instead",
            );
        }
        // No model requirement: an agent that pins none inherits the user's
        // own Codex configuration, the same way a Claude Code agent inherits
        // the user's Claude settings.
    } else if (params.runtime === "acp") {
        if (
            params.permissionMode !== undefined ||
            params.cwd !== undefined ||
            params.codex !== undefined
        ) {
            throw new AgentWriteError(
                "permissionMode, cwd and codex settings do not apply to the acp runtime — use acp.cwd instead",
            );
        }
        // The ACP agent owns its toolset; taco has no whitelist to enforce,
        // only the acp.permissions gate over its permission requests.
        if (params.tools !== undefined) {
            throw new AgentWriteError(
                "tools does not apply to the acp runtime — the external agent owns its toolset; gate it through acp.permissions",
            );
        }
        if (params.acp === undefined || params.acp.command.trim() === "") {
            throw new AgentWriteError("acp settings require a command to spawn (acp.command)");
        }
    } else if (params.codex !== undefined) {
        throw new AgentWriteError('codex settings require runtime: "codex"');
    } else if (params.acp !== undefined) {
        throw new AgentWriteError('acp settings require runtime: "acp"');
    }
    const target = params.agentType;
    const previousType = params.previousAgentType;
    const previous = currentAgents.find((a) => a.agentType === previousType);
    const { scope: requestedScope, dir: requestedDir } = editableSelection(params.layer);
    const { scope: requestedPreviousScope, dir: requestedPreviousDir } = editableSelection(
        params.previousLayer,
    );
    const previousScope =
        previousType === undefined
            ? undefined
            : (requestedPreviousScope ?? requireEditable(previous, previousType, ctx));
    // The directory the replaced definition lives in. It defaults to the
    // target's directory — the common case is an in-place edit — but a move
    // between associated directories names the old one explicitly.
    const previousDir =
        requestedPreviousDir ??
        (requestedPreviousScope === undefined && previous
            ? associatedDirOf(previous, ctx)
            : undefined) ??
        requestedDir;
    const previousDef =
        previousType !== undefined && previousScope !== undefined
            ? await readUserAgent(previousType, previousScope, ctx, previousDir)
            : undefined;
    // An unchanged directory is not re-checked: a global agent fixed to
    // another workspace's directory must stay editable from here without
    // being forced onto this workspace's choices.
    if (params.runtime === "claude-code" && params.cwd !== undefined) {
        const keptCwd = previousDef !== undefined && previousDef.cwd === params.cwd;
        if (!keptCwd) await requireAllowedCwd(params.cwd, ctx);
    }
    if (params.runtime === "codex" && params.codex?.cwd !== undefined) {
        const keptCwd = previousDef !== undefined && previousDef.codex?.cwd === params.codex.cwd;
        if (!keptCwd) await requireAllowedCwd(params.codex.cwd, ctx);
    }
    if (params.runtime === "acp" && params.acp?.cwd !== undefined) {
        const keptCwd = previousDef !== undefined && previousDef.acp?.cwd === params.acp.cwd;
        if (!keptCwd) await requireAllowedCwd(params.acp.cwd, ctx);
    }
    const scope = requestedScope ?? previousScope ?? "global";
    // An acp definition names an arbitrary command to spawn, so it lives only
    // in the user's own global scope — never a workspace or associated file a
    // clone could ship. The loader enforces the same rule for hand-written
    // files; this is the editor/RPC side.
    if (params.runtime === "acp" && scope !== "global") {
        throw new AgentWriteError(
            "acp agents live only in the global scope — the definition names an arbitrary command, so a workspace or associated directory must not carry one",
        );
    }
    const previousPath = previousDef?.filePath;
    const targetDir = agentsDirFor(
        scope,
        ctx,
        requestedDir ?? (scope === "associated" ? previousDir : undefined),
    );
    // In-place edits keep hand-written filenames; moves and renames use the new name.
    const targetPath =
        previousPath !== undefined &&
        resolve(dirname(previousPath)) === resolve(targetDir) &&
        target === previousType
            ? previousPath
            : pathFor(targetDir, target);

    // `existing` is the entry in effect for the target name. When the target
    // name is the one being edited it is the definition being replaced.
    const existing = currentAgents.find((a) => a.agentType === target);
    if (existing !== undefined && target !== previousType) {
        const provenance = resolveConfigurationLayer(existing, agentLayerRoots(ctx));
        const existingScope =
            provenance.layer !== undefined && provenance.layer.layer !== "builtin"
                ? provenance.layer.layer
                : undefined;
        const layerRank = { global: 0, associated: 1, workspace: 2 } as const;
        const shadowsFallback =
            existingScope !== undefined &&
            (layerRank[scope] > layerRank[existingScope] ||
                (scope === "workspace" && existingScope === "workspace" && !provenance.editable));
        if (!shadowsFallback) {
            throw new AgentWriteError(
                `agent type "${target}" already exists (${existing.source}) — pick another name`,
            );
        }
    }
    // The "already exists" check scans the *target* directory: a definition of
    // the same name in a different layer is a shadow, not a collision. The
    // global scope may hold an acp definition, so it must be visible here.
    const targetDefinition = (
        await loadAgentDir(targetDir, "user", scope === "global" ? { allowAcp: true } : undefined)
    ).find((agent) => agent.agentType === target && agent.filePath !== previousPath);
    if (targetDefinition || (targetPath !== previousPath && existsSync(targetPath))) {
        throw new AgentWriteError(
            `agent type "${target}" already exists in the ${scope} directory — pick another name`,
        );
    }

    await mkdir(dirname(targetPath), { recursive: true });
    await writeTextAtomic(targetPath, renderAgentMarkdown(params));
    if (previousPath !== undefined && previousPath !== targetPath) {
        await rm(previousPath, { force: true });
    }

    // Reparse what landed on disk so a YAML-invalid file surfaces here instead
    // of silently vanishing from the catalog.
    let written: AgentDefinition | null = null;
    try {
        written = parseAgentMarkdown(await readFile(targetPath, "utf-8"), targetPath, "user");
    } catch {
        written = null;
    }
    if (written === null) {
        await rm(targetPath, { force: true });
        throw new AgentWriteError("the file written to disk does not parse as an agent definition");
    }
}

/** Read one editable layer directly, including a global definition hidden by a workspace override. */
export async function readUserAgent(
    agentType: string,
    scope: AgentScope,
    ctx: AgentScopeContext = {},
    dir?: string,
): Promise<AgentDefinition> {
    if (!AGENT_TYPE_PATTERN.test(agentType)) {
        throw new AgentWriteError(`invalid agentType: ${agentType}`);
    }
    // Match loadAgents' last-definition-wins rule without assuming a filename.
    // The associated layer is searched across every granted directory when
    // the caller does not name one — the definition's own path identifies it.
    const dirs =
        scope === "associated" && dir === undefined
            ? // Reversed, so `.at(-1)` picks the same winner the catalog does:
              // the agent catalog lets a later directory override an earlier
              // one, and the user's first-listed directory must win.
              (ctx.associatedAgentDirs ?? []).map((entry) => entry.dir).reverse()
            : [agentsDirFor(scope, ctx, dir)];
    const definition = (
        await Promise.all(
            dirs.map((d) =>
                // The global scope is the only layer allowed to hold an acp
                // definition, so reading it must not filter that runtime out.
                loadAgentDir(d, "user", scope === "global" ? { allowAcp: true } : undefined),
            ),
        )
    )
        .flat()
        .filter((agent) => agent.agentType === agentType)
        .at(-1);
    if (!definition) throw new AgentWriteError(`agent not found: ${agentType}`);
    return definition;
}

/** Delete the selected definition, or the one in effect when scope is omitted. */
export async function deleteUserAgent(
    agentType: string,
    currentAgents: readonly AgentDefinition[],
    ctx: AgentScopeContext = {},
    requestedScope?: AgentScope,
    dir?: string,
): Promise<void> {
    if (requestedScope !== undefined) {
        if (!AGENT_TYPE_PATTERN.test(agentType)) {
            throw new AgentWriteError(`invalid agentType: ${agentType}`);
        }
        const definition = await readUserAgent(agentType, requestedScope, ctx, dir);
        await rm(definition.filePath, { force: true });
        return;
    }
    const previous = currentAgents.find((a) => a.agentType === agentType);
    const scope = requireEditable(previous, agentType, ctx);
    const previousDir = previous ? associatedDirOf(previous, ctx) : undefined;
    const definition = await readUserAgent(agentType, scope, ctx, dir ?? previousDir);
    await rm(definition.filePath, { force: true });
}
