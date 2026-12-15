/**
 * Write and delete SKILL.md files.
 *
 * A skill is a directory: `<skillsDir>/<name>/SKILL.md`. The directory name
 * is the skill's name — pi's loader rejects a frontmatter `name` that differs
 * from its parent directory — so the writer derives the directory from the
 * name and the client never supplies a path.
 *
 * The writable boundary is the target *directory*, checked against the
 * layers the editor owns:
 *
 *  - `$TACO_HOME/skills` — the global layer
 *  - `<workspace>/.taco/skills` — the workspace's own layer
 *  - `<associatedRoot>/.taco/skills` — for every associated directory the
 *    user granted the `skills` layer to
 *
 * This is a different whitelist from `skills.content`, which resolves a
 * client-supplied path against the already-loaded skill list. A write never
 * accepts a path at all.
 */

import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
    type AgentScope,
    ErrorCodes,
    SKILL_NAME_PATTERN,
    type SkillsDeleteParams,
    type SkillsWriteParams,
} from "@taco-ai/protocol";
import { tacoHome } from "../../config/tacoHome.ts";
import { DomainError } from "../../lib/domainError.ts";
import { parseYamlFrontmatter, stringifySkillDocument } from "../../skills/skillFrontmatter.ts";
import { writeTextAtomic } from "../../store/atomicFile.ts";
import { containsWorkspacePath, workspaceAccessPath } from "../../workspace/pathIdentity.ts";

export class SkillWriteError extends DomainError {
    constructor(message: string) {
        super(ErrorCodes.InvalidParams, message);
    }
}

/** Where a request's scopes resolve. */
export interface SkillScopeContext {
    /** The directory whose `.taco/skills` is the workspace layer. */
    readonly workspaceDir?: string;
    /** Associated roots that carry the `skills` grant. */
    readonly associatedSkillDirs?: readonly string[];
}

/** The longest a skill's frontmatter description may be (pi's limit). */
const MAX_DESCRIPTION_LENGTH = 1024;
/** The longest a skill name may be (pi's limit). */
const MAX_NAME_LENGTH = 64;

/**
 * The skills directory of one editable layer.
 *
 * `dir` names the associated root for the `associated` scope; the layer
 * directory is derived from it, so a client cannot point the writer at a
 * directory the user never granted.
 */
export function skillsDirFor(scope: AgentScope, ctx: SkillScopeContext, dir?: string): string {
    if (scope === "global") return join(tacoHome(), "skills");
    if (scope === "associated") {
        if (dir === undefined) {
            throw new SkillWriteError(
                "associated-scoped skills need the associated directory they live in",
            );
        }
        const target = resolve(dir);
        const granted = ctx.associatedSkillDirs?.some((root) => resolve(root) === target);
        if (!granted) {
            throw new SkillWriteError(`not an associated directory with the skills grant: ${dir}`);
        }
        return join(target, ".taco", "skills");
    }
    if (ctx.workspaceDir === undefined) {
        throw new SkillWriteError(
            "workspace-scoped skills need a project directory; this conversation has none",
        );
    }
    return join(ctx.workspaceDir, ".taco", "skills");
}

/**
 * Validate a skill name against pi's rules.
 *
 * The name doubles as the directory name, so it has to be a valid directory
 * name too — and the loader compares it against the frontmatter `name`.
 */
function validateName(name: string): void {
    if (!SKILL_NAME_PATTERN.test(name)) {
        throw new SkillWriteError(
            `skill name must be lowercase letters, digits and single hyphens (got "${name}")`,
        );
    }
    if (name.length > MAX_NAME_LENGTH) {
        throw new SkillWriteError(`skill name exceeds ${MAX_NAME_LENGTH} characters`);
    }
    if (name.startsWith("-") || name.endsWith("-")) {
        throw new SkillWriteError("skill name must not start or end with a hyphen");
    }
    if (name.includes("--")) {
        throw new SkillWriteError("skill name must not contain consecutive hyphens");
    }
}

/**
 * Render the SKILL.md file.
 *
 * The editor owns the whole frontmatter it writes. Reading and merging the
 * previous file would make a malformed hand-written definition impossible to
 * repair from the app, and the form has no way to edit keys it does not model.
 * Serialization uses pi's `yaml` parser, so values with colons, quotes or
 * newlines cannot break the document.
 */
function renderSkillMarkdown(params: SkillsWriteParams): string {
    const data: Record<string, unknown> = {};
    data.name = params.name;
    data.description = params.description;
    setOrDelete(data, "whenToUse", params.whenToUse?.trim() || undefined);
    // The default runtime is left implicit so the file reads like a
    // hand-written skill and follows the default if it ever changes.
    setOrDelete(data, "runAs", params.runAs === "subagent" ? "subagent" : undefined);
    setOrDelete(data, "inlineOnly", params.inlineOnly === true ? true : undefined);
    setOrDelete(
        data,
        "allowedTools",
        params.allowedTools !== undefined && params.allowedTools.length > 0
            ? [...params.allowedTools]
            : undefined,
    );
    setOrDelete(data, "model", params.model);
    return stringifySkillDocument(data, params.body);
}

function setOrDelete(target: Record<string, unknown>, key: string, value: unknown): void {
    if (value === undefined) delete target[key];
    else target[key] = value;
}

/**
 * Validate the write parameters.
 *
 * The rules pi's loader applies at read time are applied here at write time,
 * so a rejected definition never reaches disk: a file that loads as an
 * `invalid_metadata` diagnostic is worse than an error the editor shows.
 */
function validateParams(params: SkillsWriteParams): void {
    validateName(params.name);
    if (params.description.trim() === "") {
        throw new SkillWriteError("skill description is required");
    }
    if (params.description.length > MAX_DESCRIPTION_LENGTH) {
        throw new SkillWriteError(`skill description exceeds ${MAX_DESCRIPTION_LENGTH} characters`);
    }
    if (params.whenToUse !== undefined && params.whenToUse.length > 2048) {
        throw new SkillWriteError("skill whenToUse exceeds 2048 characters");
    }
    if (params.runAs !== undefined && params.runAs !== "inline" && params.runAs !== "subagent") {
        throw new SkillWriteError('skill runAs must be "inline" or "subagent"');
    }
    // A skill that runs in a subagent and refuses to run in one is a
    // contradiction the loader reports as a diagnostic; reject it outright.
    if (params.inlineOnly === true && params.runAs === "subagent") {
        throw new SkillWriteError(
            'an inlineOnly skill cannot run as a subagent — set runAs to "inline" or clear inlineOnly',
        );
    }
    if (params.allowedTools !== undefined && params.allowedTools.length === 0) {
        throw new SkillWriteError(
            "allowedTools must name at least one tool — omit the field to allow all",
        );
    }
    if (params.model !== undefined && params.model.trim() === "") {
        throw new SkillWriteError("skill model must not be empty");
    }
    if (params.body.trim() === "") {
        throw new SkillWriteError("skill body must not be empty");
    }
}

/**
 * Write a skill and return where it landed.
 *
 * The file is re-parsed after the write: a definition that does not load
 * would silently vanish from the catalog, so it is removed again and the
 * write reported as failed.
 */
export async function writeSkill(
    params: SkillsWriteParams,
    ctx: SkillScopeContext = {},
): Promise<{ filePath: string; absolutePath: string }> {
    validateParams(params);
    const scope = params.layer?.layer ?? "workspace";
    const skillsDir = skillsDirFor(
        scope,
        ctx,
        params.layer?.layer === "associated" ? params.layer.associatedDir : undefined,
    );
    const skillDir = join(skillsDir, params.name);
    const filePath = join(skillDir, "SKILL.md");
    // The name is the directory name, so a path escape is impossible — but
    // the check keeps that a property of the code rather than of the regex.
    if (dirname(filePath) !== skillDir) {
        throw new SkillWriteError(`invalid skill name: ${params.name}`);
    }
    assertInsideLayer(skillsDir, skillDir);
    await mkdir(skillDir, { recursive: true });
    // Re-check after mkdir: an existing skill directory may be a symlink, and
    // the target must remain beneath the layer the user granted.
    assertInsideLayer(skillsDir, skillDir);
    await writeTextAtomic(filePath, renderSkillMarkdown(params));
    const landed = await readFile(filePath, "utf-8").catch(() => undefined);
    if (landed === undefined || !isLoadableSkill(landed, params.name)) {
        await rm(filePath, { force: true });
        throw new SkillWriteError("the file written to disk does not load as a skill");
    }
    return { filePath: `${params.name}/SKILL.md`, absolutePath: filePath };
}

/**
 * Whether a SKILL.md would load.
 *
 * The same two conditions the loader checks: a parseable frontmatter with a
 * `name` matching the directory and a description.
 */
function isLoadableSkill(content: string, name: string): boolean {
    let frontmatter: Record<string, unknown>;
    try {
        frontmatter = parseYamlFrontmatter(content);
    } catch {
        return false;
    }
    if (frontmatter.name !== name) return false;
    const description = frontmatter.description;
    return typeof description === "string" && description.trim() !== "";
}

/** Delete a skill directory and return where it was. */
export async function deleteSkill(
    params: SkillsDeleteParams,
    ctx: SkillScopeContext = {},
): Promise<{ absolutePath: string }> {
    validateName(params.name);
    const scope = params.layer?.layer ?? "workspace";
    const skillsDir = skillsDirFor(
        scope,
        ctx,
        params.layer?.layer === "associated" ? params.layer.associatedDir : undefined,
    );
    const skillDir = join(skillsDir, params.name);
    if (dirname(skillDir) !== skillsDir) {
        throw new SkillWriteError(`invalid skill name: ${params.name}`);
    }
    assertInsideLayer(skillsDir, skillDir);
    await rm(skillDir, { recursive: true, force: true });
    return { absolutePath: skillDir };
}

/**
 * Whether a skill file sits inside a directory the editor owns.
 *
 * The writable layers are the ones `skillsDirFor` resolves to; anything else
 * — a builtin skill, a `~/.claude/skills` definition — is read-only.
 */
export function isEditableSkillPath(filePath: string, ctx: SkillScopeContext = {}): boolean {
    const layers: string[] = [join(tacoHome(), "skills")];
    if (ctx.workspaceDir !== undefined) {
        layers.push(join(ctx.workspaceDir, ".taco", "skills"));
    }
    for (const root of ctx.associatedSkillDirs ?? []) {
        layers.push(join(resolve(root), ".taco", "skills"));
    }
    return layers.some((layer) => isInside(layer, filePath));
}

function isInside(dir: string, file: string): boolean {
    return containsWorkspacePath(workspaceAccessPath(dir), workspaceAccessPath(file));
}

/** Reject a skill directory whose existing symlinks resolve outside its layer. */
function assertInsideLayer(layerDir: string, skillDir: string): void {
    if (isInside(layerDir, skillDir)) return;
    throw new SkillWriteError(
        `skill directory resolves outside the ${layerDir} layer: ${skillDir}`,
    );
}
