/** Sidecar extension wiring. Authors import types from @taco-ai/extension-api. */

export type * from "@taco-ai/extension-api";
export { activateExtensions, SessionExtensionSet, WorkspaceExtensionSet } from "./activation.ts";
export { createExtensionApi } from "./extensionApi.ts";
export type { LoadedConfig } from "./loader.ts";
export { loadExtensions } from "./loader.ts";
export type {
    ContextHookBuckets,
    LoadedEntry,
    RegistryReport,
    ToolResultHookBuckets,
} from "./registry.ts";
export { EXTERNAL_SOURCE, ExtensionRegistry } from "./registry.ts";
