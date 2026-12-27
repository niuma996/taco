/**
 * Single barrel for upstream pi type aliases used by sidecar (renames land in one file + tsc sweep; some direct imports remain). Type-only scope: runtime values/lazy loaders keep direct subpath imports to preserve tree-shaking/lazy contracts (see values.ts and node.ts).
 */

export type {
    Api,
    AssistantMessage,
    ClassifierApi,
    ClassifierContext,
    ClassifierModel,
    ClassifierResult,
    Context as ApiContext,
    Credential,
    CredentialInfo,
    CredentialStore,
    ImageContent,
    Model,
    Models,
    MutableModels,
    Provider,
    RetryPolicy,
    TextContent,
    // pi-ai's request-level thinking level — six values, without "off".
    // pi-harness's own `ThinkingLevel` (below) carries the "off" that the
    // protocol surface uses.
    ThinkingLevel as ApiThinkingLevel,
} from "@earendil-works/pi-ai";
export type {
    AgentHarness,
    AgentHarnessResources,
    AgentHarnessStreamOptions,
    AgentHarnessTool,
    AgentHarnessToolUpdateCallback,
    AgentLane,
    AgentMessage,
    AgentToolResult,
    CompactionPreparation,
    CompactionPrompts,
    CompactionSettings,
    CompactResult,
    Context,
    Entry,
    ExecutionToolContext,
    HarnessEvent,
    JsonlSessionMetadata,
    JsonlSessionRepo,
    JsonValue,
    OpenOperation,
    PromptTemplate,
    ReadOnlySession,
    Session,
    Skill,
    ThinkingLevel,
    ToolResultTruncatedEvent,
    ToolResultTruncateEffect,
    ValueSetWrite,
} from "@taco-ai/pi-harness";
