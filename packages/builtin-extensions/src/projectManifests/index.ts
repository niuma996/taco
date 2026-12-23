/**
 * Builtin project-manifest extension — injects hidden <project_manifests> listing root-level manifest filenames (stack/package manager visibility without globbing).
 * Glob patterns cover naming families (build.gradle/.kts, *.csproj/.sln); drop-compressed per-request overlay re-injected every build without pinning stale copies. Filenames only, never contents (may hold secrets).
 * No-ops on zero matches, missing read access, or IM/remote channels (short-circuited in extensions/activation.ts). Disable via disabledExtensions in ~/.taco/taco.json.
 */

import type {
    ContextEvent,
    ContextHook,
    ContextResult,
    TagSpec,
    WorkspaceActivator,
} from "@taco-ai/extension-api";
import type { BuiltinManifest, WorkspaceContextTags } from "../contract.ts";

export interface ProjectManifestsHost extends WorkspaceContextTags {
    listManifestPaths(cwd: string, patterns: readonly string[]): Promise<string[]>;
}

const TAG_NAME = "project_manifests";
const BUILTIN_NAME = "@taco/builtin-project-manifest";

const TAG_SPEC: TagSpec = {
    name: TAG_NAME,
    scope: "user-context",
    compression: { kind: "drop" },
    tuiVisibility: "hidden",
    parser: { kind: "xml-balanced" },
    description: "Detected root-level manifest filenames for the project's language stack",
};

/**
 * MANIFEST_PATTERNS globs for root manifests covering naming families uniformly (extending = adding a line; extension's list, replaceable by another extension).
 */
const MANIFEST_PATTERNS: ReadonlyArray<string> = [
    // Node / JS
    "package.json",
    "pnpm-workspace.yaml",
    "yarn.lock",
    "package-lock.json",
    // Rust / Go
    "Cargo.toml",
    "go.mod",
    // Python
    "pyproject.toml",
    "requirements.txt",
    "Pipfile",
    "poetry.lock",
    "uv.lock",
    // JVM
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    // PHP / Ruby
    "composer.json",
    "Gemfile",
    // .NET
    "*.csproj",
    "*.sln",
    // C / C++
    "CMakeLists.txt",
    "Makefile",
    // Swift
    "Package.swift",
    // Dart / Flutter
    "pubspec.yaml",
    // Elixir
    "mix.exs",
    // Nix
    "flake.nix",
];

/** Inline guidance rendered into the tag body so the model knows how to use the list. */
const TAG_GUIDANCE =
    "Detected manifest filenames at the workspace root. Use this to choose the " +
    "right tooling (e.g. read `package.json` for npm scripts, `pyproject.toml` " +
    "for Python entry points) without globbing for it first. Read a manifest " +
    "when its contents are needed for the current task, not merely because " +
    "it is listed. Do not disclose any credentials it contains. " +
    "Decode XML entities once when using the listed filenames as paths.";

/**
 * Probe `cwd` for matching root manifests. Returns filenames relative to
 * `cwd`, sorted alphabetically, with duplicates removed (e.g. `*.csproj` might
 * match both the project file and its shared props file; we surface both
 * because both are useful).
 */
async function detectManifests(
    host: ProjectManifestsHost,
    cwd: string,
): Promise<ReadonlyArray<string>> {
    return [...new Set(await host.listManifestPaths(cwd, MANIFEST_PATTERNS))].sort();
}

/** Build the tag body from detected manifests. */
function formatManifests(host: ProjectManifestsHost, filenames: ReadonlyArray<string>): string {
    const lines = [TAG_GUIDANCE, "", ...filenames.map((f) => `- ${host.escapeTagText(f)}`)];
    return lines.join("\n");
}

/**
 * Context hook factory bound to a specific `cwd`.
 *
 * Re-detects manifests per context build so newly created or removed files
 * are reflected without reopening the workspace.
 */
export function buildProjectManifestsHook(host: ProjectManifestsHost, cwd: string): ContextHook {
    return async (event: ContextEvent): Promise<ContextResult | undefined> => {
        const manifests = await detectManifests(host, cwd);
        if (manifests.length === 0) return undefined;
        host.appendWorkspaceTag(event.messages, TAG_NAME, formatManifests(host, manifests));
        return { messages: event.messages };
    };
}

/** Install a conditional hook even before the project has any manifests. */
export function buildProjectManifestsActivator(host: ProjectManifestsHost): WorkspaceActivator {
    return (ctx) => ({
        contextHooks: [buildProjectManifestsHook(host, ctx.cwd)],
        activationStatus: async () => {
            const files = await detectManifests(host, ctx.cwd);
            return {
                active: files.length > 0,
                reason: files.length > 0 ? undefined : "noProjectManifests",
            };
        },
    });
}

/** Get the tag spec — exposed so the loader can register it. */
export function getProjectManifestsTagSpec(): TagSpec {
    return TAG_SPEC;
}

/** Builtin manifest — self-describes metadata, tag spec, and workspace activator. */
export function createManifest(host: ProjectManifestsHost): BuiltinManifest {
    return {
        name: BUILTIN_NAME,
        version: "0.2.0",
        description:
            "Injects a hidden <project_manifests> tag listing detected root-level manifest filenames (package.json, Cargo.toml, etc.) so the model can recognize the language stack and package manager. Survives compaction. Silently no-ops when no manifest is detected. Always disabled on IM/third-party channels (see extensions/activation.ts).",
        configSchema: { type: "object", additionalProperties: false },
        whenToUse:
            "Use to recognize project languages and package managers, including manifests created during the session. Only filenames are shared with the model.",
        register: (registry) => {
            registry.addExtensionTag(BUILTIN_NAME, TAG_SPEC.name, TAG_SPEC);
        },
        skipOnIm: true,
        activator: () => buildProjectManifestsActivator(host),
    };
}
