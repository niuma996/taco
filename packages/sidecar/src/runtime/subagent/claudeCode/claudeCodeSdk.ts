/**
 * Boundary to the optional `@anthropic-ai/claude-agent-sdk` package and the
 * user's local `claude` CLI.
 *
 * The SDK is not a dependency of this package: installing it drags in a
 * ~240 MB platform binary, and its license (Anthropic Commercial Terms) is not
 * ours to redistribute in the bundle. It is loaded at run time instead, so the
 * types below cover only the slice of its API taco uses — checked against
 * SDK 0.3.295.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { vendorPackageRoot, vendorPrefix } from "../../../lib/vendorPackage.ts";

const CLAUDE_CODE_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** One content block of an SDK assistant/user message (Anthropic Messages API shape). */
export interface SdkContentBlock {
    type: string;
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
    tool_use_id?: string;
    content?: string | SdkContentBlock[];
    is_error?: boolean;
}

export type SdkMessage =
    | {
          type: "assistant";
          message: {
              id: string;
              model?: string;
              content: SdkContentBlock[];
              usage?: { input_tokens?: number; output_tokens?: number };
          };
      }
    | { type: "user"; message: { content: string | SdkContentBlock[] } }
    | {
          type: "result";
          subtype: string;
          is_error: boolean;
          result?: string;
          errors?: string[];
          num_turns: number;
          user_message_uuid?: string;
          user_message_uuids?: string[];
          queued_turn_count?: number;
      }
    | {
          type: "system";
          subtype: string;
          session_id?: string;
          status?: "compacting" | "requesting" | null;
          compact_result?: "success" | "failed";
          compact_error?: string;
          compact_metadata?: {
              trigger?: string;
              pre_tokens?: number;
              post_tokens?: number;
              duration_ms?: number;
          };
      };

/** Streaming input slice of the SDK's SDKUserMessage. */
export interface SdkUserMessage {
    type: "user";
    message: { role: "user"; content: string };
    parent_tool_use_id: null;
    uuid: string;
    session_id?: string;
}

type SdkPermissionMode =
    | "default"
    | "acceptEdits"
    | "bypassPermissions"
    | "plan"
    | "dontAsk"
    | "auto";

export interface SdkQueryOptions {
    pathToClaudeCodeExecutable: string;
    cwd: string;
    settingSources: Array<"user" | "project" | "local">;
    /** Omitted = Claude Code picks its own starting mode. */
    permissionMode?: SdkPermissionMode;
    /** Required by the SDK alongside `permissionMode: "bypassPermissions"`. */
    allowDangerouslySkipPermissions?: boolean;
    /** `"none"`: nothing reaches a host prompt; asks are denied in-process. */
    permissionPrompts?: "host" | "none";
    persistSession: boolean;
    resume?: string;
    strictMcpConfig: boolean;
    mcpServers: Record<string, { type: "sdk"; name: string; instance: McpServer }>;
    allowedTools?: string[];
    tools: string[] | { type: "preset"; preset: "claude_code" };
    /** Removed from the toolset entirely, even when listed in `tools`. */
    disallowedTools?: string[];
    maxTurns?: number;
    abortController: AbortController;
    env: Record<string, string>;
    systemPrompt: { type: "preset"; preset: "claude_code"; append?: string };
    stderr?: (data: string) => void;
}

export interface ClaudeAgentSdk {
    query(params: {
        prompt: string | AsyncIterable<SdkUserMessage>;
        options: SdkQueryOptions;
    }): AsyncIterable<SdkMessage> & { close?: () => void };
}

/** The SDK package is not installed where the sidecar can find it. */
class ClaudeCodeSdkMissingError extends Error {
    constructor(cause: unknown) {
        super(
            `Claude Code subagents need the optional ${CLAUDE_CODE_SDK_PACKAGE} package. ` +
                `Install it with: npm install --prefix "${vendorPrefix()}" --omit=optional ${CLAUDE_CODE_SDK_PACKAGE}`,
            { cause },
        );
        this.name = "ClaudeCodeSdkMissingError";
    }
}

/**
 * Load the SDK: normal resolution first (an npm install that has it as a
 * sibling), then `$TACO_HOME/vendor/node_modules`. `--omit=optional` in the
 * install hint skips the bundled platform binary: taco runs the user's own CLI.
 *
 * The specifier is held in a variable so neither esbuild nor tsc tries to
 * resolve the package at build time.
 */
export async function loadClaudeAgentSdk(): Promise<ClaudeAgentSdk> {
    const specifier: string = CLAUDE_CODE_SDK_PACKAGE;
    try {
        return (await import(specifier)) as ClaudeAgentSdk;
    } catch {
        // fall through to the TACO_HOME install
    }
    const fallback = join(vendorPackageRoot(specifier), "sdk.mjs");
    try {
        return (await import(pathToFileURL(fallback).href)) as ClaudeAgentSdk;
    } catch (e) {
        throw new ClaudeCodeSdkMissingError(e);
    }
}

/** What a `claude` lookup on PATH produced: a launchable path, or why there is none. */
export type ClaudeExecutableLookup = { readonly path: string } | { readonly problem: string };

const CLI_MISSING_PROBLEM =
    "Claude Code subagents need the Claude Code CLI (`claude`) on PATH. " +
    "Install Claude Code and sign in, then retry.";

/**
 * Resolve a Windows cmd-shim to the program it launches. Node refuses to
 * spawn a `.cmd` without a shell (CVE-2024-27980) and the SDK spawns without
 * one, so the shim's target is what has to be handed over. The last
 * `"%dp0%\…"` / `"%~dp0\…"` is the target: an earlier one belongs to the
 * node-executable probe cmd-shim writes when the target has a shebang.
 */
function resolveWindowsShim(shim: string): string | undefined {
    let content: string;
    try {
        content = readFileSync(shim, "utf8");
    } catch {
        return undefined;
    }
    let target: string | undefined;
    for (const match of content.matchAll(/"%(?:dp0%|~dp0)\\?([^"]+)"/gi)) target = match[1];
    if (target === undefined) return undefined;
    const resolved = resolve(dirname(shim), target.split("\\").join("/"));
    // The SDK launches a JS target through node and anything else as a native
    // binary, so a target it cannot launch is no better than the shim itself.
    return existsSync(resolved) && /\.(exe|js|mjs|cjs|ts|tsx|jsx)$/i.test(resolved)
        ? resolved
        : undefined;
}

/**
 * Locate `claude` on PATH. The sidecar merges the login-shell PATH into
 * `process.env.PATH` at startup, so nvm / Homebrew installs are visible even
 * when the sidecar was launched by launchd.
 */
export function findClaudeExecutable(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): ClaudeExecutableLookup {
    const isWin = platform === "win32";
    const rawPath = env.PATH ?? (isWin ? env.Path : undefined) ?? "";
    const dirs = rawPath
        .split(isWin ? ";" : ":")
        .map((dir) => (isWin ? dir.replace(/^"(.*)"$/, "$1") : dir))
        .filter(Boolean);
    const names = isWin ? ["claude.exe", "claude.cmd"] : ["claude"];
    let unusable: string | undefined;
    // One whole-PATH pass per name, so a `claude.exe` further down wins over a
    // `claude.cmd` earlier — only the former can be spawned without a shell.
    for (const name of names) {
        for (const dir of dirs) {
            const candidate = join(dir, name);
            if (!existsSync(candidate)) continue;
            if (!name.endsWith(".cmd")) return { path: candidate };
            const target = resolveWindowsShim(candidate);
            if (target !== undefined) return { path: target };
            unusable ??= candidate;
        }
    }
    if (unusable !== undefined) {
        return {
            problem:
                `Claude Code is on PATH only as ${unusable}, a Windows shell shim Node cannot ` +
                "launch directly, and the program it points at could not be resolved. " +
                "Reinstall Claude Code so a `claude.exe` is on PATH, then retry.",
        };
    }
    return { problem: CLI_MISSING_PROBLEM };
}
