/**
 * Builtin contract — first-party extensions bypassing permission checks
 * (trust-bypass) and landing in the `builtins` bucket to run before external.
 * Only place a builtin declares how it registers itself.
 */

import type {
    AgentMessage,
    ExtensionSource,
    SessionActivator,
    TagSpec,
    ToolResultHook,
    WorkspaceActivator,
} from "@taco-ai/extension-api";

/**
 * Minimal registry API surface exposed to builtin register functions.
 *
 * Deliberately excludes `recordLoaded`/`recordFailed` — the dispatcher
 * (`registerBuiltinExtensions`) owns that bookkeeping so a builtin can't be
 * double-recorded (once by itself, once by the dispatcher's try/catch).
 */
export interface BuiltinRegistryApi {
    readonly config: Readonly<Record<string, unknown>>;
    addSessionActivator(
        source: ExtensionSource,
        extName: string,
        activator: SessionActivator,
    ): void;
    addExtensionTag(extName: string, name: string, spec: TagSpec): boolean;
    addWorkspaceActivator(
        source: ExtensionSource,
        extName: string,
        activator: WorkspaceActivator,
    ): void;
    addToolResultInterceptor(source: ExtensionSource, hook: ToolResultHook): void;
}

/** Manifest for one built-in extension. */
interface BuiltinManifestMetadata {
    /** Extension name, e.g. "@taco/builtin-output-redaction". */
    readonly name: string;
    /**
     * The extension's own version, independent of the sidecar version. Bump
     * only when the extension itself changes; a sidecar release must not drag
     * every builtin's reported version along with it.
     */
    readonly version: string;
    /** Short description for the extensions.status report. */
    readonly description?: string;
    /** Usage guidance for the extensions.status report. */
    readonly whenToUse?: string;
    readonly configSchema?: Record<string, unknown>;
}

export type BuiltinManifest = BuiltinManifestMetadata &
    (
        | {
              /** A hook-only built-in can opt into enablement changes between runs. */
              readonly runScopedToolResultHook: ToolResultHook;
              readonly register?: never;
              readonly activator?: never;
              readonly skillDirs?: never;
              readonly skipOnIm?: never;
          }
        | {
              readonly runScopedToolResultHook?: never;
              /** Skip workspace activators on IM workspaces; startup registrations are unaffected. */
              readonly skipOnIm?: boolean;
              /**
               * Process-level registration callback.
               * Called once at startup if the builtin is not disabled.
               * Use this for hooks that do not depend on workspace cwd.
               */
              readonly register?: (registry: BuiltinRegistryApi) => void | Promise<void>;
              /**
               * Workspace-level activator factory.
               * Called once at startup to obtain an activator; the activator itself is
               * invoked once per workspace by `activateExtensions`.
               */
              readonly activator?: (
                  config: Readonly<Record<string, unknown>>,
              ) => WorkspaceActivator | Promise<WorkspaceActivator>;
              /**
               * Skill directories this extension ships, each a path relative to
               * `resourceRoot()` (e.g. "extensions/builtin/officeCli/skills"). Appended
               * to the skill scan after `resolveWorkspaceConfigSources` when the extension is enabled,
               * so disabling the extension removes its bundled skills along with the rest
               * of its contributions. Omitting this means the extension ships no skills.
               */
              readonly skillDirs?:
                  | readonly string[]
                  | ((config: Readonly<Record<string, unknown>>) => readonly string[]);
          }
    );

/** Host formatting for tags sourced from the workspace rather than the user. */
export interface WorkspaceContextTags {
    escapeTagText(text: string): string;
    appendWorkspaceTag(
        messages: AgentMessage[],
        name: string,
        escapedBody: string,
        attrs?: Readonly<Record<string, string>>,
    ): void;
}
