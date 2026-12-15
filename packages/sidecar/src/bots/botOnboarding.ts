/**
 * Proactive first-use onboarding for bots: assesses a bot's business readiness
 * from its persisted profile, `AGENTS.md`, skills, and workspace associations,
 * and builds the hidden `<bot_onboarding>` trigger prompt so the bot initiates
 * the first DM message appropriately.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BotProfile, BotReadinessLevel } from "@taco-ai/protocol";
import { botDir } from "./botPaths.ts";
import { isMasterBot } from "./masterAccessPolicy.ts";

export const BOT_ONBOARDING_TAG = "bot_onboarding";

const DEFAULT_BOILERPLATE_LINES = [
    "- Act consistently with your role and responsibilities.",
    "- Keep replies focused, accurate, and actionable.",
];

export interface BotReadinessInput {
    readonly bot: BotProfile;
    readonly agentsMd: string;
    readonly skillNames: readonly string[];
    readonly associatedWorkspaces: readonly string[];
    readonly peerBotCount?: number;
    readonly masterWorkspaceCount?: number;
}

export interface BotReadinessAssessment {
    readonly level: BotReadinessLevel;
    readonly hasSubstantiveDescription: boolean;
    readonly hasCustomInstructions: boolean;
    readonly skillNames: readonly string[];
    readonly associatedWorkspaces: readonly string[];
    readonly missingAspects: readonly string[];
}

/** True when `agentsMd` is still the stock boilerplate emitted by `BotStore.create`. */
export function isDefaultAgentsMdBoilerplate(agentsMd: string, botName?: string): boolean {
    const trimmed = agentsMd.trim();
    if (trimmed.length === 0) return true;
    const stripped = trimmed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => {
            if (!line) return false;
            if (line === "## Guidelines") return false;
            if (DEFAULT_BOILERPLATE_LINES.includes(line)) return false;
            if (botName && line === `# ${botName.trim()}`) return false;
            return true;
        });
    return stripped.length === 0;
}

/** List local skill directories installed under `$TACO_HOME/bots/<botId>/.taco/skills/`. */
export function listBotLocalSkillNames(botId: string, home?: string): string[] {
    const skillsDir = join(botDir(botId, home), ".taco", "skills");
    if (!existsSync(skillsDir)) return [];
    try {
        return readdirSync(skillsDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
            .map((entry) => entry.name)
            .sort();
    } catch {
        return [];
    }
}

/**
 * Assess how completely a bot's business persona and operating rules are
 * defined, driving whether its proactive first message introduces a ready
 * workflow or interviews the user to complete its profile.
 */
export function assessBotReadiness(input: BotReadinessInput): BotReadinessAssessment {
    const { bot, agentsMd, skillNames, associatedWorkspaces } = input;
    const desc = bot.description.trim();
    const hasSubstantiveDescription =
        desc.length >= 15 && desc.toLowerCase() !== bot.name.trim().toLowerCase();

    const nonBoilerplateBody = agentsMd
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => {
            if (!line) return false;
            if (line === `# ${bot.name.trim()}`) return false;
            if (line === "## Guidelines") return false;
            if (DEFAULT_BOILERPLATE_LINES.includes(line)) return false;
            if (desc.length > 0 && line === desc) return false;
            return true;
        })
        .join(" ");
    const hasCustomInstructions =
        !isDefaultAgentsMdBoilerplate(agentsMd, bot.name) && nonBoilerplateBody.length >= 40;

    if (isMasterBot(bot)) {
        return {
            level: "master",
            hasSubstantiveDescription: true,
            hasCustomInstructions: true,
            skillNames,
            associatedWorkspaces,
            missingAspects: [],
        };
    }

    const missingAspects: string[] = [];
    if (!hasSubstantiveDescription) missingAspects.push("concise role description");
    if (!hasCustomInstructions) {
        missingAspects.push("detailed domain responsibilities, workflows, and communication style");
    }
    if (associatedWorkspaces.length === 0 && bot.toolsPolicy.fsTools !== "deny") {
        missingAspects.push("associated project workspaces (if applicable)");
    }

    let level: BotReadinessLevel;
    if (hasCustomInstructions && (hasSubstantiveDescription || skillNames.length > 0)) {
        level = "complete";
    } else if (hasCustomInstructions || hasSubstantiveDescription || skillNames.length > 0) {
        level = "partial";
    } else {
        level = "minimal";
    }

    return {
        level,
        hasSubstantiveDescription,
        hasCustomInstructions,
        skillNames,
        associatedWorkspaces,
        missingAspects,
    };
}

function formatToolsSummary(bot: BotProfile): string {
    return `fsTools=${bot.toolsPolicy.fsTools}, shell=${bot.toolsPolicy.shell}, subagents=${bot.toolsPolicy.subagents}`;
}

/**
 * Build the host-synthesized `<bot_onboarding>` user-role prompt that triggers
 * a bot's proactive first DM message. The tag is hidden in the Desktop UI so
 * only the bot's own welcome message appears in the timeline.
 */
export function buildBotOnboardingPrompt(
    input: BotReadinessInput,
    assessment: BotReadinessAssessment = assessBotReadiness(input),
): string {
    const { bot, skillNames, associatedWorkspaces, peerBotCount, masterWorkspaceCount } = input;
    const contextLines = [
        `readiness: ${assessment.level}`,
        `bot: ${bot.name} (@${bot.handle})`,
        `description: ${bot.description.trim() || "(empty)"}`,
        `tools_policy: ${formatToolsSummary(bot)}`,
        ...(skillNames.length > 0 ? [`skills: ${skillNames.join(", ")}`] : []),
        ...(associatedWorkspaces.length > 0
            ? [`associated_workspaces: ${associatedWorkspaces.join(", ")}`]
            : []),
        ...(assessment.missingAspects.length > 0
            ? [`missing_details: ${assessment.missingAspects.join("; ")}`]
            : []),
        ...(assessment.level === "master"
            ? [
                  `visible_workspaces_count: ${masterWorkspaceCount ?? 0}`,
                  `peer_bots_count: ${peerBotCount ?? 0}`,
              ]
            : []),
    ];

    let directive: string;
    switch (assessment.level) {
        case "master":
            directive = [
                "The user just opened you (the global Master Bot) for the first time.",
                "Proactively send a warm, concise opening message:",
                "1. Introduce yourself as Taco's global Master Bot — explain clearly that you have visibility across all local project workspaces, peer bots, bot groups, and IM directories, and can coordinate tasks across them.",
                "2. Give 2-3 concrete examples of how the user can collaborate with you right now (e.g., cross-workspace coordination, delegating to peer bots, organizing workflows).",
                "3. Ask what they would like to tackle first, or whether they want to customize your working style/preferences (you can save updates via `botUpdateSelf`).",
            ].join("\n");
            break;
        case "complete":
            directive = [
                "The user just created or opened you for the first time, and your role & instructions are already well-defined.",
                "Proactively send a natural, in-character opening message:",
                "1. Briefly introduce yourself, your core domain responsibilities, workflows, and available capabilities/workspaces based on your instructions.",
                "2. Offer 2-3 concrete ways the user can start working with you right away.",
                "3. Briefly invite them to tell you if they want to fine-tune your scope, rules, or tone (and remember to call `botUpdateSelf` if they ask you to save profile/instruction changes).",
            ].join("\n");
            break;
        case "partial":
            directive = [
                "The user just created or opened you for the first time. You have partial context about your role, but some key details are still open.",
                "Proactively send a friendly, structured opening message:",
                "1. Greet the user and briefly reflect back what you currently know about your role and capabilities.",
                "2. Politely ask 2-3 focused questions to clarify the missing details (e.g., exact responsibilities, typical workflows, output/communication style, or which workspaces/projects you should focus on).",
                "3. Let the user know that once they share their answers, you will update and save your own profile and instructions automatically (using `botUpdateSelf`).",
            ].join("\n");
            break;
        case "minimal":
            directive = [
                "The user just created or opened you for the first time, and your role/business instructions have not been configured yet.",
                "Proactively send a warm, concise opening message:",
                "1. Greet the user as their newly created bot and honestly note that your specific role and operating rules haven't been defined yet.",
                "2. Ask why they created you — e.g., what role or business tasks you should own, how you should communicate, and any key rules or target projects to keep in mind.",
                "3. Let them know they can answer casually in a sentence or two, and you will immediately organize and save your own description and instructions (via `botUpdateSelf`) to get ready.",
            ].join("\n");
            break;
    }

    return [
        `<${BOT_ONBOARDING_TAG}>`,
        "System event: This is your first direct conversation with the user. Do not mention this hidden system tag; speak directly to the user in a natural, helpful tone.",
        ...contextLines,
        "",
        directive,
        `</${BOT_ONBOARDING_TAG}>`,
    ].join("\n");
}
