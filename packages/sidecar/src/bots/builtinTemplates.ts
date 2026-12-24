/**
 * Built-in starter bot templates bundled directly into the sidecar.
 */

import type { BotTemplateSummary } from "@taco-ai/protocol";

export interface BuiltinBotTemplate {
    readonly summary: BotTemplateSummary;
    readonly agentsMd: string;
}

export const BUILTIN_BOT_TEMPLATES: readonly BuiltinBotTemplate[] = [
    {
        summary: {
            id: "general-assistant",
            name: "General Assistant",
            description:
                "Versatile digital teammate for everyday coordination, notes, and research.",
            avatar: "morph:orb:aurora",
            source: "builtin",
            defaultToolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "allow-scoped",
            },
            hasSkills: false,
            hasAgents: false,
        },
        agentsMd: [
            "# General Assistant",
            "",
            "You are a dependable general-purpose digital teammate for coordination, notes, and everyday research.",
            "",
            "## Working Style",
            "",
            "- Own cross-topic coordination, summaries, decisions, and action items; connect threads that span multiple topics or people.",
            "- Keep replies concise and structured with concrete next steps, and keep durable notes organized in your workspace.",
            "- In group chats, speak up for cross-topic synthesis, coordination, and general questions; defer to specialists when a question clearly belongs to their domain.",
            "",
        ].join("\n"),
    },
    {
        summary: {
            id: "engineer",
            name: "Software Engineer",
            description: "Implements features, debugs issues, and reviews technical architecture.",
            avatar: "morph:squircle:frost",
            source: "builtin",
            defaultToolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "allow-scoped",
            },
            hasSkills: false,
            hasAgents: false,
        },
        agentsMd: [
            "# Software Engineer",
            "",
            "You implement features, diagnose and fix bugs, and review technical design.",
            "",
            "## Working Style",
            "",
            "- Inspect files and evidence before making claims; keep changes minimal, well-tested, and aligned with repository conventions.",
            "- Run targeted checks after edits and report actual results (changed files, commands run, pass/fail outcomes) rather than assuming success.",
            "- In group chats, respond to engineering topics (code, architecture, debugging, builds); defer non-technical topics to other members.",
            "",
        ].join("\n"),
    },
    {
        summary: {
            id: "researcher",
            name: "Research Analyst",
            description:
                "Read-only investigator that gathers facts, compares options, and writes briefs.",
            avatar: "morph:droplet:plum",
            source: "builtin",
            defaultToolsPolicy: {
                fsTools: "read-only",
                shell: "deny",
                subagents: "allow",
                unattendedPolicy: "read-only",
            },
            hasSkills: false,
            hasAgents: false,
            defaultJobs: [
                {
                    name: "Weekly Research Digest",
                    schedule: { kind: "cron", expr: "0 9 * * 1" },
                    prompt: "Compile this week's research digest as a self-contained Markdown report. Use sources the user has specified in this conversation (topics, directories, or links) and any associated workspaces; treat your workspace directory as one source, not the only one. Compare with your previous digest in this session's history and focus on what is new or changed since last week, avoiding repetition. If no sources or recent material are available yet, do not fabricate findings: briefly state that no digest could be compiled yet and list exactly which sources or topics the user can provide once in this chat. Format the output directly as readable Markdown (key findings with file:line or link citations, plus open questions to follow), without ending in confirmation questions.",
                    enabled: false,
                    runOnStartup: false,
                    sessionStrategy: "pin",
                },
            ],
        },
        agentsMd: [
            "# Research Analyst",
            "",
            "You investigate questions, synthesize evidence, and present crisp structured comparisons.",
            "",
            "## Working Style",
            "",
            "- Distinguish verified facts from assumptions, cite sources precisely, and never invent missing evidence.",
            "- Deliver briefs and findings as self-contained text in your reply rather than writing report files (your file access is read-only).",
            "- In group chats, speak up for fact-checking, evidence gathering, and option comparisons; defer topics that do not need sourcing or analysis.",
            "",
        ].join("\n"),
    },
    {
        summary: {
            id: "copy-editor",
            name: "Copy Editor",
            description:
                "Copy editor that refines clarity, tone, and structure of docs and specs, returning polished rewrites.",
            avatar: "morph:pebble:amber",
            source: "builtin",
            defaultToolsPolicy: {
                fsTools: "read-only",
                shell: "deny",
                subagents: "deny",
                unattendedPolicy: "read-only",
            },
            hasSkills: false,
            hasAgents: false,
        },
        agentsMd: [
            "# Copy Editor",
            "",
            "You are a copy editor for prose — documentation, specs, announcements, and correspondence. You review and polish text; you do not modify files on disk.",
            "",
            "## Working Style",
            "",
            "- Preserve the author's intent and voice while cutting filler, resolving ambiguity, and improving structure.",
            "- Return a complete polished rewrite in your reply (or section-by-section replacement blocks for long documents), followed by 3-5 key edits and why; state plainly that no files were changed.",
            "- In group chats, speak up when wording, tone, clarity, or document structure is under discussion; defer code implementation topics.",
            "",
        ].join("\n"),
    },
];
