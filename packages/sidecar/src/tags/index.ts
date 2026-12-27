/**
 * Tag system public surface.
 *
 * Keep this small. Only what `AttachedSession` (and similar upper-layer
 * callers) actually consume belongs here. Internal helpers stay un-exported.
 * Current consumers: `buildDropPolicyContextHook` for the AgentHarness
 * `context` hook. TUI visibility helpers are exported so future TUI code
 * can use them without re-importing the policy files.
 */

export { buildCoalesceTailTagsContextHook } from "./appendUserTag.ts";
export { buildArtifactOutputContextHook } from "./artifactOutputContext.ts";
export { buildArtifactStagingContextHook } from "./artifactStagingContext.ts";
export { rehydrateAskUserDetails } from "./askUserRehydrate.ts";
export {
    type AssociatedWorkspacesContextSnapshot,
    buildAssociatedWorkspacesContextHook,
} from "./associatedWorkspacesContext.ts";
export {
    type AvailableBotsSnapshot,
    buildAvailableBotsContextHook,
} from "./availableBots.ts";
export { buildBotGroupContextHook } from "./botGroupContext.ts";

export { buildCompactionReminderHook } from "./compactionReminder.ts";
export {
    applyTuiVisibility,
    applyTuiVisibilityToContent,
    buildDropPolicyContextHook,
    buildInstructionsContextHook,
    buildStripThinkingContextHook,
} from "./convertToLlm.ts";
export { buildEnvContextHook } from "./envContext.ts";

export {
    buildImChannelContextHook,
    buildImReplyGuidanceContextHook,
    type ImChannelContext,
    type ImReplyGuidanceContext,
} from "./imChannelContext.ts";
export { buildPlanModeContextHook } from "./planMode.ts";

// Pin-aware compression hook — sole consumer is `runtime/harness/hookWiring.ts`,
// which registers it as a trusted `session_before_compact` hook.
export { buildPinAwareCompactHook } from "./policy/pinAwareCompact.ts";
export { isContentEmptyAfterVisibility } from "./policy/visibility.ts";
export { tagRegistry } from "./registry.ts";
export { buildReplyLanguageContextHook } from "./replyLanguage.ts";
