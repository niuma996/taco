/**
 * Builtin project-manifest extension. Injects a single hidden `<project_manifests>`
 * tag listing the root-level manifest files detected in the workspace, so the model
 * can see the language stack and package manager without having to glob for them.
 *
 * Glob patterns (rather than exact filenames) so the detector handles families
 * with multiple conventions — `build.gradle` and `build.gradle.kts` for the JVM
 * Gradle family, `*.csproj` / `*.sln` for .NET, etc.
 *
 * The tag is `pin`-compressed: it survives compaction so the model doesn't lose
 * the stack signal after context truncation. Filenames only — never the files'
 * contents (a manifest may embed secrets).
 *
 * Silently no-ops when no manifest matches, when the workspace lacks read access,
 * or on IM/third-party channels (the activator is short-circuited in
 * `extensions/activation.ts` so the tag never reaches the remote platform).
 *
 * Disable via `disabledExtensions: ["@taco/builtin-project-manifest"]` in
 * ~/.taco/taco.json.
 */

import type { ContextEvent, ContextResult } from "../../../extensions/types.ts";
import { appendUserTag } from "../../../tags/appendUserTag.ts";
import { escapeTagText, tagWrap } from "../../../tags/builder.ts";
import type { TagSpec } from "../../../tags/types.ts";
import {
    listSearchFiles,
    MANIFEST_SAFE_DEFAULT_IGNORES,
    relativeSearchPath,
} from "../../../workspace/workspaceSearch.ts";
import type { BuiltinManifest } from "../../builtinContract.ts";
import type { ContextHook, WorkspaceActivator } from "../../types.ts";

const TAG_NAME = "project_manifests";
const BUILTIN_NAME = "@taco/builtin-project-manifest";

const TAG_SPEC: TagSpec = {
    name: TAG_NAME,
    scope: "user-context",
    compression: { kind: "pin" },
    tuiVisibility: "hidden",
    parser: { kind: "xml-balanced" },
    description: "Detected root-level manifest filenames for the project's language stack",
};

/**
 * Glob patterns for well-known root-level manifests. Glob (rather than exact
 * filename match) so families with multiple conventions — Gradle's `.gradle` /
 * `.gradle.kts`, .NET's `*.csproj` / `*.sln` — are covered uniformly.
 *
 * Adding a new ecosystem means adding one or two lines here. There is no
 * "core" notion of which languages the sidecar supports; this list is one
 * builtin extension's opinion, and can be replaced by a different extension
 * that ships its own patterns.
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
async function detectManifests(cwd: string): Promise<ReadonlyArray<string>> {
    const matches = await listSearchFiles(MANIFEST_PATTERNS, {
        root: cwd,
        ignores: MANIFEST_SAFE_DEFAULT_IGNORES,
    });
    return [...new Set(matches.map((path) => relativeSearchPath(cwd, path)))].sort();
}

/** Build the tag body from detected manifests. */
function formatManifests(filenames: ReadonlyArray<string>): string {
    const lines = [TAG_GUIDANCE, "", ...filenames.map((f) => `- ${escapeTagText(f)}`)];
    return lines.join("\n");
}

/**
 * Context hook factory bound to a specific `cwd`.
 *
 * Re-detects manifests per context build so newly created or removed files
 * are reflected without reopening the workspace.
 */
export function buildProjectManifestsHook(cwd: string): ContextHook {
    return async (event: ContextEvent): Promise<ContextResult | undefined> => {
        const manifests = await detectManifests(cwd);
        if (manifests.length === 0) return undefined;
        appendUserTag(
            event.messages,
            tagWrap(TAG_NAME, formatManifests(manifests), { source: "workspace" }),
            "external-data",
        );
        return { messages: event.messages };
    };
}

/** Install a conditional hook even before the project has any manifests. */
export function buildProjectManifestsActivator(): WorkspaceActivator {
    return (ctx) => ({
        contextHooks: [buildProjectManifestsHook(ctx.cwd)],
        activationStatus: async () => {
            const files = await detectManifests(ctx.cwd);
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
export const manifest: BuiltinManifest = {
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
    activator: buildProjectManifestsActivator,
};
