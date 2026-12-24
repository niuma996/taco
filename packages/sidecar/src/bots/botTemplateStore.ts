/**
 * File-backed bot template store (`$TACO_HOME/bot-templates/<templateId>/`)
 * plus built-in starter templates.
 */

import { randomBytes } from "node:crypto";
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type {
    BotTemplateDefaultJob,
    BotTemplateSummary,
    BotTemplatesDeleteResult,
    BotTemplatesImportDirParams,
    BotTemplatesListResult,
    BotTemplatesSaveFromBotParams,
    BotToolsPolicy,
    JobScheduleSpec,
    SessionStrategy,
} from "@taco-ai/protocol";
import { ErrorCodes, isValidBotId, makeBotCwd } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { DomainError } from "../lib/domainError.ts";
import { createLogger } from "../lib/logger.ts";
import type { Job } from "../scheduler/types.ts";
import { writeJsonAtomic, writeTextAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";
import { botDir, deriveBotSlug } from "./botPaths.ts";
import type { BotStore } from "./botStore.ts";
import { BUILTIN_BOT_TEMPLATES } from "./builtinTemplates.ts";

export interface BotTemplateControl {
    list(): BotTemplatesListResult;
    saveFromBot(
        params: BotTemplatesSaveFromBotParams,
    ): Promise<{ readonly template: BotTemplateSummary }>;
    importDir(
        params: BotTemplatesImportDirParams,
    ): Promise<{ readonly template: BotTemplateSummary }>;
    delete(templateId: string): Promise<BotTemplatesDeleteResult>;
}

const log = createLogger("bots:templateStore");

const DEFAULT_TEMPLATE_TOOLS_POLICY: BotToolsPolicy = {
    fsTools: "allow",
    shell: "allow",
    subagents: "allow",
};

class BotTemplateNotFoundError extends DomainError {
    constructor(readonly templateId: string) {
        super(ErrorCodes.NotFound, `Bot template not found: ${templateId}`);
    }
}

export class BotTemplateValidationError extends DomainError {
    constructor(message: string) {
        super(ErrorCodes.InvalidParams, message);
    }
}

interface StoredTemplateManifest {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly avatar?: string;
    readonly defaultToolsPolicy: BotToolsPolicy;
    readonly defaultJobs?: readonly BotTemplateDefaultJob[];
}

export interface ResolvedBotTemplate {
    readonly summary: BotTemplateSummary;
    readonly agentsMd: string;
    readonly dirPath?: string;
}

export interface BotTemplateStoreOptions {
    readonly home?: string;
}

function templatesRoot(home: string): string {
    return join(home, "bot-templates");
}

function templateDir(id: string, home: string): string {
    if (!isValidBotId(id)) throw new BotTemplateValidationError(`invalid templateId: "${id}"`);
    return join(templatesRoot(home), id);
}

function parseToolsPolicy(raw: unknown): BotToolsPolicy {
    if (!raw || typeof raw !== "object") return DEFAULT_TEMPLATE_TOOLS_POLICY;
    const p = raw as Record<string, unknown>;
    const unattended =
        p.unattendedPolicy === "read-only" ||
        p.unattendedPolicy === "queue-approval" ||
        p.unattendedPolicy === "allow-scoped"
            ? p.unattendedPolicy
            : undefined;
    let channels: BotToolsPolicy["channels"];
    if (p.channels && typeof p.channels === "object") {
        const ch = p.channels as Record<string, unknown>;
        if (ch.mode === "deny") {
            channels = { mode: "deny" };
        } else if (ch.mode === "allowlist") {
            const allowedChannels = Array.isArray(ch.allowedChannels)
                ? [
                      ...new Set(
                          ch.allowedChannels
                              .filter((id): id is string => typeof id === "string")
                              .map((id) => id.trim())
                              .filter(Boolean),
                      ),
                  ]
                : [];
            const allowedRoutes = Array.isArray(ch.allowedRoutes)
                ? ch.allowedRoutes.filter(
                      (r): r is { channelId: string; peerId: string; chatId: string } =>
                          Boolean(r && typeof r === "object") &&
                          typeof (r as Record<string, unknown>).channelId === "string" &&
                          typeof (r as Record<string, unknown>).peerId === "string" &&
                          typeof (r as Record<string, unknown>).chatId === "string",
                  )
                : [];
            channels = {
                mode: "allowlist",
                ...(allowedChannels.length > 0 ? { allowedChannels } : {}),
                ...(allowedRoutes.length > 0 ? { allowedRoutes } : {}),
            };
        }
    }
    return {
        fsTools:
            p.fsTools === "read-only" || p.fsTools === "deny" || p.fsTools === "allow"
                ? p.fsTools
                : "allow",
        shell: p.shell === "deny" ? "deny" : "allow",
        subagents: p.subagents === "deny" ? "deny" : "allow",
        ...(unattended ? { unattendedPolicy: unattended } : {}),
        ...(channels ? { channels } : {}),
    };
}

function parseScheduleSpec(raw: unknown): JobScheduleSpec | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const s = raw as Record<string, unknown>;
    if (s.kind === "cron" && typeof s.expr === "string" && s.expr.trim().length > 0) {
        return {
            kind: "cron",
            expr: s.expr.trim(),
            ...(typeof s.tz === "string" && s.tz.trim().length > 0 ? { tz: s.tz.trim() } : {}),
        };
    }
    if (s.kind === "interval" && typeof s.ms === "number" && Number.isInteger(s.ms) && s.ms >= 1) {
        return { kind: "interval", ms: s.ms };
    }
    return undefined;
}

function parseDefaultJobs(raw: unknown): BotTemplateDefaultJob[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: BotTemplateDefaultJob[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const j = item as Record<string, unknown>;
        const name = typeof j.name === "string" ? j.name.trim() : "";
        const prompt = typeof j.prompt === "string" ? j.prompt.trim() : "";
        const schedule = parseScheduleSpec(j.schedule);
        if (!name || !prompt || !schedule) continue;
        const strategy: SessionStrategy | undefined =
            j.sessionStrategy === "new" ||
            j.sessionStrategy === "reuse" ||
            j.sessionStrategy === "pin"
                ? j.sessionStrategy
                : undefined;
        out.push({
            name,
            schedule,
            prompt,
            ...(typeof j.enabled === "boolean" ? { enabled: j.enabled } : {}),
            ...(typeof j.runOnStartup === "boolean" ? { runOnStartup: j.runOnStartup } : {}),
            ...(strategy ? { sessionStrategy: strategy } : {}),
        });
    }
    return out.length > 0 ? out : undefined;
}

function assertNoSymlinks(targetPath: string): void {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
        throw new BotTemplateValidationError(
            `symlinks are not allowed in imported bot templates: ${targetPath}`,
        );
    }
    if (stat.isDirectory()) {
        for (const entry of readdirSync(targetPath)) {
            assertNoSymlinks(join(targetPath, entry));
        }
    }
}

function copyOptionalSubdir(srcDir: string, dstDir: string, rejectSymlinks = false): boolean {
    if (!existsSync(srcDir)) return false;
    if (rejectSymlinks) assertNoSymlinks(srcDir);
    mkdirSync(dstDir, { recursive: true });
    cpSync(srcDir, dstDir, { recursive: true });
    return true;
}

export class BotTemplateStore {
    private readonly mutations = new SerialChain();

    constructor(private readonly options: BotTemplateStoreOptions = {}) {}

    private home(): string {
        return this.options.home ?? tacoHome();
    }

    private readUserTemplate(id: string): ResolvedBotTemplate | undefined {
        const dir = templateDir(id, this.home());
        const manifestPath = join(dir, "template.json");
        const agentsPath = join(dir, "AGENTS.md");
        if (!existsSync(manifestPath) || !existsSync(agentsPath)) return undefined;
        try {
            const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
            if (typeof raw.name !== "string" || raw.name.trim().length === 0) return undefined;
            const defaultJobs = parseDefaultJobs(raw.defaultJobs);
            const summary: BotTemplateSummary = {
                id,
                name: raw.name.trim(),
                description: typeof raw.description === "string" ? raw.description : "",
                ...(typeof raw.avatar === "string" && raw.avatar.length > 0
                    ? { avatar: raw.avatar }
                    : {}),
                source: "user",
                defaultToolsPolicy: parseToolsPolicy(raw.defaultToolsPolicy),
                hasSkills: existsSync(join(dir, ".taco", "skills")),
                hasAgents: existsSync(join(dir, ".taco", "agents")),
                ...(defaultJobs ? { defaultJobs } : {}),
            };
            return {
                summary,
                agentsMd: readFileSync(agentsPath, "utf8"),
                dirPath: dir,
            };
        } catch (err) {
            log.warn(`ignoring malformed bot template ${manifestPath}: ${String(err)}`);
            return undefined;
        }
    }

    /**
     * Rename user template directories whose id now collides with a built-in
     * (e.g. an old user template exported as `copy-editor` before the built-in
     * took that id). Keeps user templates selectable and deletable instead of
     * being shadowed by builtin resolution.
     */
    private migrateCollidingUserTemplateIds(): void {
        const root = templatesRoot(this.home());
        if (!existsSync(root)) return;
        const builtinIds = new Set(BUILTIN_BOT_TEMPLATES.map((t) => t.summary.id));
        for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !isValidBotId(entry.name) || !builtinIds.has(entry.name)) {
                continue;
            }
            const oldDir = join(root, entry.name);
            if (
                !existsSync(join(oldDir, "template.json")) ||
                !existsSync(join(oldDir, "AGENTS.md"))
            ) {
                continue;
            }
            let nextId = `${entry.name}-user`;
            while (builtinIds.has(nextId) || existsSync(join(root, nextId))) {
                nextId = `${entry.name}-user-${randomBytes(3).toString("hex")}`;
            }
            try {
                renameSync(oldDir, join(root, nextId));
                try {
                    const manifestPath = join(root, nextId, "template.json");
                    const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
                        string,
                        unknown
                    >;
                    writeFileSync(
                        manifestPath,
                        `${JSON.stringify({ ...raw, id: nextId }, null, 2)}\n`,
                        "utf8",
                    );
                } catch {
                    // Directory name is authoritative for user template ids.
                }
                log.warn(
                    `migrated user bot template id "${entry.name}" -> "${nextId}" to avoid built-in collision`,
                );
            } catch (err) {
                log.warn(
                    `failed to migrate colliding user bot template "${entry.name}": ${String(err)}`,
                );
            }
        }
    }

    list(): BotTemplateSummary[] {
        this.migrateCollidingUserTemplateIds();
        const out: BotTemplateSummary[] = BUILTIN_BOT_TEMPLATES.map((t) => t.summary);
        const root = templatesRoot(this.home());
        if (existsSync(root)) {
            for (const entry of readdirSync(root, { withFileTypes: true })) {
                if (!entry.isDirectory() || !isValidBotId(entry.name)) continue;
                const loaded = this.readUserTemplate(entry.name);
                if (loaded) out.push(loaded.summary);
            }
        }
        return out;
    }

    resolve(templateId: string): ResolvedBotTemplate {
        this.migrateCollidingUserTemplateIds();
        const builtin = BUILTIN_BOT_TEMPLATES.find((t) => t.summary.id === templateId);
        if (builtin) {
            return { summary: builtin.summary, agentsMd: builtin.agentsMd };
        }
        if (isValidBotId(templateId)) {
            const user = this.readUserTemplate(templateId);
            if (user) return user;
        }
        throw new BotTemplateNotFoundError(templateId);
    }

    /** Copy optional `.taco/{skills,agents}` from a user template into a newly created bot dir. */
    applyAssetsToBotDir(template: ResolvedBotTemplate, targetBotDir: string): void {
        if (!template.dirPath) return;
        copyOptionalSubdir(
            join(template.dirPath, ".taco", "skills"),
            join(targetBotDir, ".taco", "skills"),
            true,
        );
        copyOptionalSubdir(
            join(template.dirPath, ".taco", "agents"),
            join(targetBotDir, ".taco", "agents"),
            true,
        );
    }

    private allocateTemplateId(name: string): string {
        const slug = deriveBotSlug(name);
        const builtinIds = new Set(BUILTIN_BOT_TEMPLATES.map((t) => t.summary.id));
        let id = slug;
        while (builtinIds.has(id) || existsSync(templateDir(id, this.home()))) {
            id = `${slug}-${randomBytes(3).toString("hex")}`;
        }
        return id;
    }

    /** Export an existing bot as a reusable local template bundle (including its scheduled jobs if available). */
    saveFromBot(
        botStore: BotStore,
        params: BotTemplatesSaveFromBotParams,
        listBotJobs?: (botCwd: string) => Promise<readonly Job[]>,
    ): Promise<BotTemplateSummary> {
        return this.mutations.run(async () => {
            this.migrateCollidingUserTemplateIds();
            const { bot, agentsMd } = botStore.get(params.botId);
            const name = (params.name ?? bot.name).trim();
            if (name.length === 0) {
                throw new BotTemplateValidationError("template name must not be empty");
            }
            const id = this.allocateTemplateId(name);
            const dstDir = templateDir(id, this.home());
            mkdirSync(dstDir, { recursive: true });

            const srcDir = botDir(bot.id, this.home());
            const hasSkills = copyOptionalSubdir(
                join(srcDir, ".taco", "skills"),
                join(dstDir, ".taco", "skills"),
                true,
            );
            const hasAgents = copyOptionalSubdir(
                join(srcDir, ".taco", "agents"),
                join(dstDir, ".taco", "agents"),
                true,
            );

            const botCwd = makeBotCwd(bot.id);
            const rawJobs = listBotJobs ? await listBotJobs(botCwd).catch(() => []) : [];
            const defaultJobs: BotTemplateDefaultJob[] = [];
            for (const job of rawJobs) {
                if (job.command !== "agent.invoke" || job.args.workspace !== botCwd) continue;
                const prompt = typeof job.args.prompt === "string" ? job.args.prompt.trim() : "";
                if (!prompt || !job.name.trim()) continue;
                defaultJobs.push({
                    name: job.name.trim(),
                    schedule: job.schedule,
                    prompt,
                    // Export paused so bots created from this template never fire unexpectedly.
                    enabled: false,
                    runOnStartup: job.run_on_startup,
                    ...(job.sessionStrategy ? { sessionStrategy: job.sessionStrategy } : {}),
                });
            }

            const { channels: _omittedChannels, ...portableToolsPolicy } = bot.toolsPolicy;
            const manifest: StoredTemplateManifest = {
                id,
                name,
                description: (params.description ?? bot.description).trim(),
                ...(bot.avatar ? { avatar: bot.avatar } : {}),
                defaultToolsPolicy: portableToolsPolicy,
                ...(defaultJobs.length > 0 ? { defaultJobs } : {}),
            };
            await writeJsonAtomic(join(dstDir, "template.json"), manifest, {
                indent: 2,
                trailingNewline: true,
            });
            await writeTextAtomic(join(dstDir, "AGENTS.md"), agentsMd);
            return { ...manifest, source: "user", hasSkills, hasAgents };
        });
    }

    /**
     * Import a local template bundle directory (containing `AGENTS.md` and optional
     * `template.json` / `.taco/`) OR a single standalone Markdown file (`AGENTS.md` / `*.md`).
     */
    importDir(params: BotTemplatesImportDirParams): Promise<BotTemplateSummary> {
        return this.mutations.run(async () => {
            this.migrateCollidingUserTemplateIds();
            const srcPath = resolve(params.dirPath);
            if (!existsSync(srcPath)) {
                throw new BotTemplateValidationError(`template path does not exist: ${srcPath}`);
            }
            const srcLstat = lstatSync(srcPath);
            if (srcLstat.isSymbolicLink()) {
                throw new BotTemplateValidationError(
                    `symlinks are not allowed in imported bot templates: ${srcPath}`,
                );
            }
            const isSingleFile = statSync(srcPath).isFile();
            if (isSingleFile) {
                if (extname(srcPath).toLowerCase() !== ".md") {
                    throw new BotTemplateValidationError(
                        `single-file template import requires a .md file: ${srcPath}`,
                    );
                }
                const agentsMd = readFileSync(srcPath, "utf8");
                const fileStem = basename(srcPath, extname(srcPath));
                const headingMatch = agentsMd.match(/^#\s+(.+)$/m);
                const inferredName =
                    fileStem.toLowerCase() === "agents" && headingMatch?.[1]
                        ? headingMatch[1].trim()
                        : fileStem;
                const name = (params.name ?? inferredName).trim();
                if (name.length === 0) {
                    throw new BotTemplateValidationError("template name must not be empty");
                }
                const id = this.allocateTemplateId(name);
                const dstDir = templateDir(id, this.home());
                mkdirSync(dstDir, { recursive: true });
                const manifest: StoredTemplateManifest = {
                    id,
                    name,
                    description: "",
                    defaultToolsPolicy: DEFAULT_TEMPLATE_TOOLS_POLICY,
                };
                await writeJsonAtomic(join(dstDir, "template.json"), manifest, {
                    indent: 2,
                    trailingNewline: true,
                });
                await writeTextAtomic(join(dstDir, "AGENTS.md"), agentsMd);
                return { ...manifest, source: "user", hasSkills: false, hasAgents: false };
            }

            const srcDir = srcPath;
            const agentsPath = join(srcDir, "AGENTS.md");
            if (!existsSync(agentsPath)) {
                throw new BotTemplateValidationError(
                    `template directory must contain AGENTS.md: ${srcDir}`,
                );
            }
            assertNoSymlinks(agentsPath);
            const manifestPath = join(srcDir, "template.json");
            let rawManifest: Record<string, unknown> = {};
            if (existsSync(manifestPath)) {
                assertNoSymlinks(manifestPath);
                try {
                    rawManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
                        string,
                        unknown
                    >;
                } catch (err) {
                    throw new BotTemplateValidationError(
                        `invalid template.json in ${srcDir}: ${String(err)}`,
                    );
                }
            }
            const name = (
                params.name ??
                (typeof rawManifest.name === "string" ? rawManifest.name : basename(srcDir))
            ).trim();
            if (name.length === 0) {
                throw new BotTemplateValidationError("template name must not be empty");
            }
            const id = this.allocateTemplateId(name);
            const dstDir = templateDir(id, this.home());
            mkdirSync(dstDir, { recursive: true });

            const hasSkills = copyOptionalSubdir(
                join(srcDir, ".taco", "skills"),
                join(dstDir, ".taco", "skills"),
                true,
            );
            const hasAgents = copyOptionalSubdir(
                join(srcDir, ".taco", "agents"),
                join(dstDir, ".taco", "agents"),
                true,
            );
            const defaultJobs = parseDefaultJobs(rawManifest.defaultJobs);
            const manifest: StoredTemplateManifest = {
                id,
                name,
                description:
                    typeof rawManifest.description === "string"
                        ? rawManifest.description.trim()
                        : "",
                ...(typeof rawManifest.avatar === "string" && rawManifest.avatar.length > 0
                    ? { avatar: rawManifest.avatar }
                    : {}),
                defaultToolsPolicy: parseToolsPolicy(rawManifest.defaultToolsPolicy),
                ...(defaultJobs ? { defaultJobs } : {}),
            };
            await writeJsonAtomic(join(dstDir, "template.json"), manifest, {
                indent: 2,
                trailingNewline: true,
            });
            await writeTextAtomic(join(dstDir, "AGENTS.md"), readFileSync(agentsPath, "utf8"));
            return { ...manifest, source: "user", hasSkills, hasAgents };
        });
    }

    delete(templateId: string): Promise<BotTemplatesDeleteResult> {
        return this.mutations.run(async () => {
            this.migrateCollidingUserTemplateIds();
            if (BUILTIN_BOT_TEMPLATES.some((t) => t.summary.id === templateId)) {
                throw new BotTemplateValidationError(
                    `cannot delete built-in template "${templateId}"`,
                );
            }
            const dir = templateDir(templateId, this.home());
            if (!existsSync(dir)) {
                throw new BotTemplateNotFoundError(templateId);
            }
            rmSync(dir, { recursive: true, force: true });
            return { templateId, deleted: true };
        });
    }
}
