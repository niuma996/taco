/**
 * Tag registry — single source of truth for all known tags and their specs
 * (compression policy / TUI visibility / parser).
 *
 * Built-in tags live in the frozen `BUILTIN_TAG_REGISTRY` literal; extensions
 * append at runtime via `registerExtensionTag`. Adding a new entry propagates
 * automatically to all policy helpers (pin / drop / visibility / pinAwareCompact).
 */

import { defineTag } from "./builder.ts";
import { IM_QUOTES_TAG } from "./imQuotes.ts";
import { MESSAGE_QUOTES_TAG } from "./messageQuotes.ts";
import type { TagSpec } from "./types.ts";

/** Frozen builtin literal — drives the `as const` types and the eager
 *  `validateBuiltinRegistry()` check at module load. Do not mutate. */
const BUILTIN_TAG_REGISTRY = {
    /** Structured instructions loaded from CLAUDE.md / AGENTS.md / DESIGN.md. */
    instructions: defineTag({
        name: "instructions",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Structured instructions loaded from CLAUDE.md / AGENTS.md / DESIGN.md",
    }),

    /** cwd + local date/time. Injected every LLM call. */
    env: defineTag({
        name: "env",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Environment awareness block (cwd, OS, etc.)",
    }),

    /** IM channel identity (platform type + instance id). Injected for IM sessions. */
    im_channel: defineTag({
        name: "im_channel",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "IM channel awareness (type + channel_id) — injected for IM sessions only",
    }),

    /** Bot group chat context (roster + attention level). Injected during bot group turns. */
    bot_group: defineTag({
        name: "bot_group",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Bot group awareness (group_id + attention + roster) — injected during bot group turns only",
    }),

    /** Active bots and bot groups available for dispatch from workspaces and channels. */
    available_bots: defineTag({
        name: "available_bots",
        scope: "user-context",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Active bots and bot groups available for dispatch from workspaces and channels",
    }),

    /** Async bot or bot-group completion notice delivered back to the calling session. */
    bot_dispatch_result: defineTag({
        name: "bot_dispatch_result",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Async bot or bot-group completion notice delivered back to the calling workspace or channel session",
    }),

    /** Host-synthesized sender provenance and reply guidance prepended to peer-bot and external direct messages. */
    bot_direct_message: defineTag({
        name: "bot_direct_message",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Host-synthesized sender provenance and reply guidance prepended to peer-bot and external direct messages",
    }),

    /** Host-synthesized provenance and execution guidance prepended to workspace tasks delegated by a bot. */
    bot_delegation: defineTag({
        name: "bot_delegation",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Host-synthesized provenance and execution guidance prepended to workspace tasks delegated by a bot",
    }),

    /** Background workspace delegation settlement notice injected back into the originating bot session. */
    bot_delegation_result: defineTag({
        name: "bot_delegation_result",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Background workspace delegation settlement notice injected back into the originating bot session",
    }),

    /** Host-synthesized provenance and untrusted-input guidance prepended to IM-bridged bot messages. */
    im_bridge_inbound: defineTag({
        name: "im_bridge_inbound",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Host-synthesized provenance and untrusted-input guidance prepended to IM-bridged bot messages",
    }),

    /** Mobile/IM reply formatting and async-subagent guidance — injected for IM and IM-bridged bot turns. */
    im_reply_guidance: defineTag({
        name: "im_reply_guidance",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Mobile/IM reply formatting and async-subagent guidance — injected for IM and IM-bridged bot turns",
    }),

    /** Structured unread bot-group message batch delivered to a member bot session. */
    group_messages: defineTag({
        name: "group_messages",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "ephemeral",
        parser: { kind: "xml-balanced" },
        description: "Structured unread bot-group message batch delivered to a member bot session",
    }),

    /** Mid-turn bot-group message injected via steer while a member bot turn is active. */
    group_live_update: defineTag({
        name: "group_live_update",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "ephemeral",
        parser: { kind: "xml-balanced" },
        description:
            "Mid-turn bot-group message injected via steer while a member bot turn is active",
    }),

    /** Host-synthesized metadata and unattended guidance for a scheduled job turn. */
    scheduled_job: defineTag({
        name: "scheduled_job",
        scope: "user-context",
        // NOT `drop`: drop-policy runs on every LLM call and would strip the
        // guidance before the model reads it. `summarize` keeps it visible to
        // the model like ordinary turn context.
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Host-synthesized metadata and unattended guidance prepended to a scheduled job prompt",
    }),

    /** Host-synthesized onboarding trigger for a bot's first DM turn — model-visible, hidden in TUI. */
    bot_onboarding: defineTag({
        name: "bot_onboarding",
        scope: "user-request",
        // Keep in context like ordinary conversation content (not `drop`, which strips before the LLM sees it).
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Host-synthesized trigger for a bot's proactive first-use message (hidden in TUI, model-visible)",
    }),

    /** Per-turn artifact output directory directive for authorized IM turns. */
    artifact_output: defineTag({
        name: "artifact_output",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Per-turn private artifact output directory directive — injected for authorized IM turns only",
    }),

    /** Session-private artifact staging directory for local main sessions. */
    artifact_staging: defineTag({
        name: "artifact_staging",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Session-private artifact staging directory (outside the workspace) — injected for local main sessions",
    }),

    /** Per-turn language directive from the desktop UI. */
    reply_language: defineTag({
        name: "reply_language",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Per-turn directive: language the assistant must reply in, set by the desktop UI's current language.",
    }),

    /** Parsed askUser answers rehydrated into tool result details. */
    ask_user_context: defineTag({
        name: "ask_user_context",
        scope: "user-request",
        compression: { kind: "pin" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Injected askUser answer (questions + selected answers) — model-visible, hidden in TUI",
    }),

    /** Injected skill body content — pinned across its first compaction, then compressible. */
    skill_body: defineTag({
        name: "skill_body",
        scope: "system",
        compression: { kind: "pinOnce", dedupAttr: "name" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Injected skill body — pinned once per `name` attr so active skills survive compaction without leaking forever",
    }),

    /** User-level memory from ~/.taco/memory/MEMORY.md. */
    memory: defineTag({
        name: "memory",
        scope: "user-context",
        // Resident, not pinOnce: the hook injects at the tail on every context
        // build, the tag never persists into history, so compaction never sees
        // it — and never needs to. This is what keeps memory present across
        // compactions in long IM sessions that roll forever and only ever
        // compact. `drop` matches the sibling transform-injected tags: if a
        // stale copy ever lands in history, the drop policy strips it and the
        // fresh injection wins.
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "User-level memory context — appended from ~/.taco/memory/MEMORY.md",
    }),

    /** Directories the workspace is associated with — injected per turn. */
    associated_workspaces: defineTag({
        name: "associated_workspaces",
        scope: "user-context",
        // Resident, not pinned: the hook re-injects at the tail on every
        // context build and the tag never persists into history, so
        // compaction never sees it. Matches the sibling transform-injected
        // tags — a stale copy in history is dropped and the fresh injection
        // wins.
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Directories associated with this workspace — the model may cd into them and read files there",
    }),

    /** Continuation guidance for unfinished tasks. */
    active_tasks: defineTag({
        name: "active_tasks",
        scope: "user-context",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Unfinished active-task guidance injected each turn (continue/terminate)",
    }),

    /** Injected once after each compaction to inform the model the context was compressed. */
    compaction_reminder: defineTag({
        name: "compaction_reminder",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Post-compaction notification — fires once per compaction, then dropped",
    }),

    /** Injected when the model hasn't used TodoWrite for 10+ assistant turns with unfinished tasks. */
    todo_reminder: defineTag({
        name: "todo_reminder",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Reminder to update the task list via TodoWrite when it goes stale",
    }),

    /** Injected while plan mode is active to constrain the model to read-only planning. */
    plan_mode: defineTag({
        name: "plan_mode",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Read-only planning mode directive injected while plan mode is active",
    }),

    /** Injected into a subagent session when nearing its turn or wall-clock budget. */
    subagent_budget: defineTag({
        name: "subagent_budget",
        scope: "system",
        compression: { kind: "drop" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Subagent run-budget warning injected near turn or wall-clock limits",
    }),

    [IM_QUOTES_TAG]: defineTag({
        name: IM_QUOTES_TAG,
        scope: "user-request",
        compression: { kind: "summarize" },
        tuiVisibility: "quote",
        parser: { kind: "xml-balanced" },
        description: "Historical messages quoted by an IM sender; reference material only",
    }),

    [MESSAGE_QUOTES_TAG]: defineTag({
        name: MESSAGE_QUOTES_TAG,
        scope: "user-request",
        compression: { kind: "summarize" },
        tuiVisibility: "quote",
        parser: { kind: "xml-balanced" },
        description: "Earlier conversation messages quoted by the user; reference material only",
    }),

    /** Local send time of a user message — rides inside the message. */
    message_meta: defineTag({
        name: "message_meta",
        scope: "user-request",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Local send time of the user's message",
    }),

    /** Files the user attached to a message — paths the model can read. */
    attachments: defineTag({
        name: "attachments",
        scope: "user-request",
        // NOT `drop`: that policy runs on every LLM call, so the model would
        // never see the paths. NOT `pin`: in a long IM session the notices
        // would pile up forever. `summarize` leaves it as ordinary
        // conversation content; the files stay on disk if a summary drops it.
        compression: { kind: "summarize" },
        // Hidden: the desktop renders attachment chips from the structured
        // list the sidecar attaches to the pushed message. Showing the raw
        // tag would put machine-facing paths in the user's own bubble.
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Files attached to the user's message — absolute paths on disk",
    }),

    /** Marks the isolation request as already satisfied in a handed-off user task. */
    worktree_handoff: defineTag({
        name: "worktree_handoff",
        scope: "user-context",
        compression: { kind: "summarize" },
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description: "Managed worktree handoff provenance; prevents recursive isolation requests",
    }),

    /** Runtime envelope for collaboration data, never new user authorization. */
    agent_message: defineTag({
        name: "agent_message",
        scope: "user-context",
        // Messages must reach the model before ordinary compaction summarizes them.
        compression: { kind: "summarize" },
        tuiVisibility: "ephemeral",
        parser: { kind: "xml-balanced" },
        description: "Agent collaboration message envelope — routing metadata, not authorization",
    }),

    /** Injected into a parent session when one of its background subagents settles. */
    subagent_result: defineTag({
        name: "subagent_result",
        scope: "user-context",
        // NOT `drop`: that policy is applied by `buildDropPolicyContextHook` on
        // every LLM call (hookWiring), not just at compaction time, so it would
        // strip this notice out of the context before the model ever read it —
        // the parent would be woken by a delivery whose content had vanished and
        // would report the subagent as still running. `summarize` has no special
        // handler, which is exactly right: the notice reaches the model as
        // ordinary conversation content and is summarized like any other text.
        compression: { kind: "summarize" },
        // Hidden, not ephemeral: with the result text on disk the body is all
        // machine-facing plumbing, so showing the stripped inner content would
        // put a bare path and an instruction to the model in the user's chat.
        // The user learns the task came back from the subagent card, and from
        // the sentence the guidance asks the model to open with.
        tuiVisibility: "hidden",
        parser: { kind: "xml-balanced" },
        description:
            "Background subagent completion notice — carries the result's on-disk path, not its text",
    }),
} as const satisfies Record<string, TagSpec>;

/** Public mutable registry — seed from the frozen builtin literal at module
 *  load; extensions may append at runtime via `registerExtensionTag`. */
export const tagRegistry: Record<string, TagSpec> = { ...BUILTIN_TAG_REGISTRY };

const TAG_SCOPES = new Set<string>([
    "system",
    "user-context",
    "user-request",
    "assistant-output",
    "summary",
]);

const COMPRESSION_KINDS = new Set<string>(["pin", "pinOnce", "summarize", "drop"]);

const TUI_VISIBILITIES = new Set<string>(["visible", "hidden", "ephemeral", "quote"]);

const PARSER_KINDS = new Set<string>(["xml-balanced"]);

const BUILTIN_NAMES_SET = new Set<string>(Object.keys(BUILTIN_TAG_REGISTRY));

/**
 * Register an extension-supplied tag. Returns `true` on success; `false` on rejection.
 * Validates: name is non-empty, no builtin collision, not already registered
 * (first extension wins), scope/kind/visibility/parser are valid unions, description
 * is a string. Fail-isolation: never throws.
 */
export function registerExtensionTag(spec: TagSpec): boolean {
    if (!spec || typeof spec !== "object") return false;
    const { name } = spec;
    if (typeof name !== "string" || name.length === 0) return false;
    if (BUILTIN_NAMES_SET.has(name)) return false;
    if (Object.hasOwn(tagRegistry, name)) return false;
    if (!TAG_SCOPES.has(spec.scope as string)) return false;
    if (!COMPRESSION_KINDS.has(spec.compression.kind as string)) return false;
    if (
        (spec.compression.kind === "pin" || spec.compression.kind === "pinOnce") &&
        spec.compression.dedupAttr !== undefined &&
        (typeof spec.compression.dedupAttr !== "string" || spec.compression.dedupAttr.length === 0)
    ) {
        return false;
    }
    if (!TUI_VISIBILITIES.has(spec.tuiVisibility as string)) return false;
    if (!PARSER_KINDS.has(spec.parser.kind as string)) return false;
    if (typeof spec.description !== "string") return false;

    tagRegistry[name] = defineTag(spec);
    return true;
}

/** Remove a tag installed by an extension registration that is being rolled back. */
export function unregisterExtensionTag(name: string): void {
    if (!BUILTIN_NAMES_SET.has(name)) Reflect.deleteProperty(tagRegistry, name);
}

/**
 * Eagerly validate the builtin registry.
 *
 * Runs once at module load on the *frozen* `BUILTIN_TAG_REGISTRY` literal.
 * Only checks that each spec's `name` matches its registry key. The registry
 * literal IS the source of truth — no external union is consulted.
 */
function validateBuiltinRegistry(): void {
    for (const [key, spec] of Object.entries(BUILTIN_TAG_REGISTRY)) {
        if (spec.name !== key) {
            throw new Error(
                `[tags/registry] spec.name mismatch for key "${key}": spec.name="${spec.name}".`,
            );
        }
    }
}

validateBuiltinRegistry();
