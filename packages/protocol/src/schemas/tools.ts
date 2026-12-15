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

/**
 * The layers a write may target — `layerRefSchema` minus the read-only
 * builtin layer. The schema rejects `builtin` on the wire instead of
 * letting it fail deeper in the handler.
 */
export const editableLayerRefSchema = Type.Union([
    Type.Object(
        {
            layer: Type.Literal("associated"),
            associatedDir: Type.String({ minLength: 1, maxLength: 4096 }),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            layer: Type.Union([Type.Literal("global"), Type.Literal("workspace")]),
        },
        { additionalProperties: false },
    ),
]);

/**
 * List filter over the catalog. Unlike `layerRefSchema`, the associated
 * layer may be named without pinning one directory: the pane's associated
 * view lists every granted directory merged until the user picks one.
 */
export const layerFilterSchema = Type.Union([
    Type.Object(
        {
            layer: Type.Literal("associated"),
            associatedDir: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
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

/** Shared with the desktop editor and sidecar's semantic validator. */
export const AGENT_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const AGENT_TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

/**
 * A skill's name is its directory name — pi's loader requires the
 * frontmatter `name` to equal the parent directory, so the pattern here is
 * the same rule the loader enforces.
 */
export const SKILL_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export const agentsListSchema = Type.Object({
    workspace,
    layer: Type.Optional(layerFilterSchema),
});

export const agentsContentSchema = Type.Object({
    workspace,
    agentType: Type.String({ minLength: 1 }),
    // Select one exact layer when the catalog holds the same type in several.
    layer: Type.Optional(layerRefSchema),
});

const agentType = Type.String({
    minLength: 1,
    maxLength: 64,
    pattern: AGENT_TYPE_PATTERN.source,
});

// acp only: an external agent spoken to over Agent Client Protocol. Records
// keep YAML-friendly maps for env/headers; the runner converts to the ACP
// wire arrays. Closed shapes so a typo is rejected instead of ignored.
const acpServerName = Type.String({
    minLength: 1,
    maxLength: 64,
    pattern: "^[a-zA-Z0-9_-]+$",
});
const acpStringMap = Type.Record(
    Type.String({ minLength: 1, maxLength: 128 }),
    Type.String({ maxLength: 4096 }),
    { maxProperties: 64 },
);
const acpMcpServerSchema = Type.Union([
    Type.Object(
        {
            type: Type.Literal("http"),
            name: acpServerName,
            url: Type.String({ minLength: 1, maxLength: 2048 }),
            headers: Type.Optional(acpStringMap),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            type: Type.Literal("sse"),
            name: acpServerName,
            url: Type.String({ minLength: 1, maxLength: 2048 }),
            headers: Type.Optional(acpStringMap),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            name: acpServerName,
            command: Type.String({ minLength: 1, maxLength: 512 }),
            args: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 64 })),
            env: Type.Optional(acpStringMap),
        },
        { additionalProperties: false },
    ),
]);
const acpAgentConfigSchema = Type.Object(
    {
        command: Type.String({ minLength: 1, maxLength: 512 }),
        args: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 64 })),
        env: Type.Optional(acpStringMap),
        // Shares the claude-code allow-list (the workspace directory or one of
        // its associated directories); omitted = the calling workspace.
        cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        // taco's gate over the agent's own permission requests. Deliberately
        // NOT named sandbox/approvalPolicy: ACP has no sandbox, the profile
        // only answers `session/request_permission` callbacks.
        permissions: Type.Optional(
            Type.Union([
                Type.Literal("read-only"),
                Type.Literal("workspace-write"),
                Type.Literal("danger-full-access"),
            ]),
        ),
        mcpServers: Type.Optional(Type.Array(acpMcpServerSchema, { maxItems: 16 })),
    },
    { additionalProperties: false },
);

export const agentsWriteSchema = Type.Object({
    workspace,
    // Omitted means "global" on create and unchanged on edit. IM conversations
    // reject "workspace" because they have no project directory.
    layer: Type.Optional(editableLayerRefSchema),
    agentType,
    description: Type.String({ minLength: 1, maxLength: 1024 }),
    whenToUse: Type.Optional(Type.String({ maxLength: 2048 })),
    runtime: Type.Optional(
        Type.Union([
            Type.Literal("standard"),
            Type.Literal("claude-code"),
            Type.Literal("codex"),
            Type.Literal("acp"),
        ]),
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
    // acp only: which external agent to spawn and how to reach it. The command
    // runs as a child process per run and speaks ACP over stdio.
    acp: Type.Optional(acpAgentConfigSchema),
    systemPrompt: Type.String({ maxLength: 65536 }),
    // Present on rename: after the new file is written, the old definition is
    // deleted. Changing layer moves the definition and removes the old file too.
    previousAgentType: Type.Optional(agentType),
    // Identifies the layer of a shadowed source definition when editing it in
    // place, or the directory it leaves when it moves between layers.
    previousLayer: Type.Optional(editableLayerRefSchema),
});

export const agentsDeleteSchema = Type.Object({
    workspace,
    agentType,
    layer: Type.Optional(editableLayerRefSchema),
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
    layer: Type.Optional(layerFilterSchema),
});

export const skillContentSchema = Type.Object({
    workspace,
    filePath: Type.String({ minLength: 1 }),
    // Select one exact layer when the catalog holds the same name in several.
    layer: Type.Optional(layerRefSchema),
});

/**
 * `skills.write` params — create or replace a SKILL.md.
 *
 * The target directory is derived from `layer`, never taken from the client:
 * the server picks `<skillsDir>/<name>/SKILL.md` and rejects a layer the user
 * never granted.
 */
export const skillsWriteSchema = Type.Object({
    workspace,
    // Omitted means "workspace" on create and unchanged on edit.
    layer: Type.Optional(editableLayerRefSchema),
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
    layer: Type.Optional(editableLayerRefSchema),
});
