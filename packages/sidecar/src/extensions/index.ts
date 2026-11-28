/** Sidecar extension wiring. Authors import types from @taco-ai/extension-api. */

export type * from "@taco-ai/extension-api";
export { SessionExtensionSet, WorkspaceExtensionSet } from "./activation.ts";

export { loadExtensions } from "./loader.ts";
export type {
    ContextHookBuckets,
    ToolResultHookBuckets,
} from "./registry.ts";
export { ExtensionRegistry } from "./registry.ts";
