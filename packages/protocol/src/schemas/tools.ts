/**
 * tools.* / agents.* / skills.* RPC param schemas — the catalog reads.
 *
 * These schemas are the single definition of the request shape: the exported
 * `*Params` types are derived from them.
 */
import { Type } from "typebox";
import { workspaceIdSchema } from "./fields.js";

const workspace = workspaceIdSchema;

export const toolsListSchema = Type.Object({ workspace });

const catalogScope = Type.Union([
    Type.Literal("global"),
    Type.Literal("workspace"),
    Type.Literal("associated"),
    Type.Literal("builtin"),
]);

export const layerRefSchema = Type.Union([
    Type.Object(
        {
            layer: Type.Literal("associated"),
            associatedDir: Type.String({ minLength: 1, maxLength: 4096 }),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            layer: Type.Union([
                Type.Literal("global"),
                Type.Literal("workspace"),
                Type.Literal("builtin"),
            ]),
        },
        { additionalProperties: false },
    ),
]);

const editableAgentScope = Type.Union([
    Type.Literal("global"),
    Type.Literal("workspace"),
    Type.Literal("associated"),
]);

/** Shared with the desktop editor and sidecar's semantic validator. */
export const AGENT_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const AGENT_TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

/**
 * A skill's name is its directory name — pi's loader requires the
 * frontmatter `name` to equal the parent directory, so the pattern here is
 * the same rule the loader enforces.
 */
export const SKILL_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/**
 * The associated directory a definition is stored in.
 *
 * Only meaningful for `scope: "associated"`; ignored otherwise. The server
 * matches it against the granted roots — a client cannot name a directory
 * the user never granted.
 */
const associatedDir = Type.Optional(Type.String({ minLength: 1, maxLength: 4096 }));

export const agentsListSchema = Type.Object({
    workspace,
    scope: Type.Optional(catalogScope),
    dir: associatedDir,
});

export const agentsContentSchema = Type.Object({
    workspace,
    agentType: Type.String({ minLength: 1 }),
    // Select a specific layer when a workspace definition shadows a global one.
    scope: Type.Optional(catalogScope),
    // Select one associated directory when two granted roots define the same type.
    dir: associatedDir,
    layer: Type.Optional(layerRefSchema),
});

const agentType = Type.String({
    minLength: 1,
    maxLength: 64,
    pattern: AGENT_TYPE_PATTERN.source,
});

const agentScope = editableAgentScope;

export const agentsWriteSchema = Type.Object({
    workspace,
    // Omitted means "global" on create and unchanged on edit. IM conversations
    // reject "workspace" because they have no project directory.
    scope: Type.Optional(agentScope),
    agentType,
    description: Type.String({ minLength: 1, maxLength: 1024 }),
    whenToUse: Type.Optional(Type.String({ maxLength: 2048 })),
    runtime: Type.Optional(
        Type.Union([Type.Literal("standard"), Type.Literal("claude-code"), Type.Literal("codex")]),
    ),
    maxTurns: Type.Integer({ minimum: 1, maximum: 500 }),
    // Wall-clock budget for a background spawn of this agent, in minutes.
    // Omitted = derived from the turn budget (see backgroundTimeoutMs).
    timeoutMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
    tools: Type.Optional(
        Type.Array(
            Type.String({
                minLength: 1,
                maxLength: 128,
                pattern: AGENT_TOOL_NAME_PATTERN.source,
            }),
            { maxItems: 64 },
        ),
    ),
    permissionMode: Type.Optional(
        Type.Union([
            Type.Literal("auto"),
            Type.Literal("default"),
            Type.Literal("acceptEdits"),
            Type.Literal("plan"),
            Type.Literal("dontAsk"),
            Type.Literal("bypassPermissions"),
            Type.Literal("inherit"),
        ]),
    ),
    // claude-code only: an absolute workspace or associated directory. The
    // handler rejects paths outside that set; omitted means the calling workspace.
    cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    // codex only: engine-specific settings. Sandbox/approval names follow the
    // Codex SDK, not Claude Code's permissionMode — the semantics differ.
    // Closed shape: unknown keys are rejected on the wire instead of ignored.
    codex: Type.Optional(
        Type.Object(
            {
                cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
                model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
                sandbox: Type.Optional(
                    Type.Union([
                        Type.Literal("read-only"),
                        Type.Literal("workspace-write"),
                        Type.Literal("danger-full-access"),
                    ]),
                ),
                approvalPolicy: Type.Optional(
                    Type.Union([
                        Type.Literal("untrusted"),
                        Type.Literal("on-failure"),
                        Type.Literal("on-request"),
                        Type.Literal("never"),
                    ]),
                ),
            },
            { additionalProperties: false },
        ),
    ),
    systemPrompt: Type.String({ maxLength: 65536 }),
    // Present on rename: after the new file is written, the old definition is
    // deleted. Changing scope moves the definition and removes the old file too.
    previousAgentType: Type.Optional(agentType),
    // Identifies a shadowed source definition when editing it in place.
    previousScope: Type.Optional(editableAgentScope),
    // The associated directory the definition is stored in. Required when
    // `scope` is "associated"; the server rejects a directory the user never
    // granted the `agents` layer to.
    dir: associatedDir,
    // The associated directory the replaced definition lives in. Defaults to
    // `dir`; needed when the definition moves between associated directories.
    previousDir: associatedDir,
});

export const agentsDeleteSchema = Type.Object({
    workspace,
    agentType,
    scope: Type.Optional(editableAgentScope),
    dir: associatedDir,
});

/**
 * `agents.runtimeStatus` params — process-scoped. Only "codex" is queryable;
 * other runtimes have no managed installation. Closed shape so a caller
 * cannot smuggle in package/version selectors.
 */
export const agentsRuntimeStatusSchema = Type.Object(
    { runtime: Type.Literal("codex") },
    { additionalProperties: false },
);

/**
 * `agents.installRuntime` params — process-scoped. The sidecar installs
 * exactly the pinned managed SDK; the schema names no package or version and
 * rejects any caller-supplied ones via the closed shape.
 */
export const agentsInstallRuntimeSchema = Type.Object(
    { runtime: Type.Literal("codex") },
    { additionalProperties: false },
);

export const skillsListSchema = Type.Object({
    workspace,
    scope: Type.Optional(catalogScope),
    dir: associatedDir,
});

export const skillContentSchema = Type.Object({
    workspace,
    filePath: Type.String({ minLength: 1 }),
    scope: Type.Optional(catalogScope),
    dir: associatedDir,
    layer: Type.Optional(layerRefSchema),
});

/**
 * `skills.write` params — create or replace a SKILL.md.
 *
 * The target directory is derived from `scope` (+ `dir`), never taken from
 * the client: the server picks `<skillsDir>/<name>/SKILL.md` and rejects a
 * scope/dir pair the user never granted.
 */
export const skillsWriteSchema = Type.Object({
    workspace,
    // Omitted means "workspace" on create and unchanged on edit.
    scope: Type.Optional(editableAgentScope),
    dir: associatedDir,
    name: Type.String({
        minLength: 1,
        maxLength: 64,
        pattern: SKILL_NAME_PATTERN.source,
    }),
    description: Type.String({ minLength: 1, maxLength: 1024 }),
    whenToUse: Type.Optional(Type.String({ maxLength: 2048 })),
    runAs: Type.Optional(Type.Union([Type.Literal("inline"), Type.Literal("subagent")])),
    inlineOnly: Type.Optional(Type.Boolean()),
    allowedTools: Type.Optional(
        Type.Array(
            Type.String({
                minLength: 1,
                maxLength: 128,
                pattern: AGENT_TOOL_NAME_PATTERN.source,
            }),
            { maxItems: 64 },
        ),
    ),
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    body: Type.String({ minLength: 1, maxLength: 65536 }),
});

/** `skills.delete` params — remove a skill directory. */
export const skillsDeleteSchema = Type.Object({
    workspace,
    name: Type.String({
        minLength: 1,
        maxLength: 64,
        pattern: SKILL_NAME_PATTERN.source,
    }),
    scope: Type.Optional(editableAgentScope),
    dir: associatedDir,
});
