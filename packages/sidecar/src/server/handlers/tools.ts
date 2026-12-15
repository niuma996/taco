/**
 * tools.* handler — list workspace-available tools (builtin +
 * extension + session). Sources: workspace.tools
 * (defaultToolsWithTasks() + extension tools, dedupOverride already
 * applied) and workspace.sessionRegistry.getListingTools()
 * (session-level agent / skill). Categories: "builtin" /
 * "external" (may override same-named builtin) / "session"
 * (main-session-only meta-tools). availableInSubagent is an
 * OR-aggregation UI signal across workspace.agents whitelists.
 */

import type { ToolEntry, ToolsListResult } from "@taco-ai/protocol";
import { isToolVisibleForAnySubagent } from "../../agents/filterTools.ts";
import { createLogger } from "../../lib/logger.ts";
import { type ToolAccessPolicy, toolBlockedReason } from "../../runtime/toolAssembly.ts";
import { addToolsSchema } from "../../tools/addTools.ts";
import type { ResolveExtensionFileAccess } from "../../tools/fileAccess.ts";
import type { TacoTool } from "../../tools/index.ts";
import { registerMethod } from "../methodRegistry.ts";

const log = createLogger("tools.list");

const BOT_ONLY_TOOL_NAMES = new Set([
    "botListPeers",
    "botSendMessage",
    "botSendToGroup",
    "groupReadHistory",
    "groupNoReply",
    "botUpdateSelf",
    "botDelegateToWorkspace",
    "botListChannelTargets",
    "botSendToChannel",
]);

function dimensionNoteForTool(
    name: string,
    scopeKind: string | undefined,
): ToolEntry["dimensionNote"] {
    if (name === "worktreeStart") return "workspace-only";
    if (BOT_ONLY_TOOL_NAMES.has(name)) return "bot-only";
    if (scopeKind === "im" && (name === "agent" || name === "askUser")) {
        return "im-unregistered";
    }
    return undefined;
}

function toEntry(
    tool: Pick<TacoTool, "name" | "label" | "description" | "parameters">,
    category: ToolEntry["category"],
    availableInSubagent: boolean | undefined,
    policy: ToolAccessPolicy | undefined,
    resolveExt: ResolveExtensionFileAccess | undefined,
    scopeKind: string | undefined,
): ToolEntry {
    const blockedReason = toolBlockedReason(tool.name, policy, resolveExt);
    const dimensionNote = dimensionNoteForTool(tool.name, scopeKind);
    return {
        name: tool.name,
        label: tool.label,
        description: tool.description,
        category,
        inputSchema: tool.parameters,
        availableInSubagent,
        ...(blockedReason ? { blocked: true, blockedReason } : {}),
        ...(dimensionNote ? { dimensionNote } : {}),
    };
}

export function registerToolsHandlers(): void {
    registerMethod("toolsList", true, async ({ workspace }): Promise<ToolsListResult> => {
        // workspace.tools is the merged result of defaultToolsWithTasks()
        // plus extension tools (extension same-named tools override
        // builtin). Used for `tools.list` and other sessionId-independent
        // surfaces.
        const baseTools = workspace.tools;
        // The built-in tools the access policy removed. They are not in
        // `baseTools` — the model never receives them — but a listing that
        // dropped them would make a restricted workspace look like it never
        // had those tools.
        const policyBlocked = workspace.policyBlockedTools ?? [];
        const policy = workspace.getToolPolicy?.();
        const resolveExt = workspace.fileAccess?.resolver;
        const scopeKind = workspace.scope?.kind;

        const extContribs = workspace.extensions?.toolsWithSource() ?? [];
        const extNames = new Set(extContribs.map((e) => e.tool.name));

        // Subagent visibility (OR-aggregation): under the full
        // workspace.agents whitelist set, whether a depth=1 subagent
        // has a path to the tool.
        const whitelists = workspace.agents.map((a) => a.tools);
        const computeVisible = (name: string): boolean | undefined => {
            if (whitelists.length === 0) return undefined;
            return isToolVisibleForAnySubagent(name, whitelists);
        };

        // builtin: non-extension tools the workspace offers — the ones the
        // model may call, plus the ones the policy took away.
        const builtin: ToolEntry[] = [
            ...baseTools.filter((t) => !extNames.has(t.name)),
            ...policyBlocked.filter((t) => !extNames.has(t.name)),
        ].map((t) => toEntry(t, "builtin", computeVisible(t.name), policy, resolveExt, scopeKind));

        // external: tools registered by an extension (may override
        // a same-named builtin)
        const external: ToolEntry[] = extContribs.map((e) =>
            toEntry(e.tool, "external", computeVisible(e.tool.name), policy, resolveExt, scopeKind),
        );

        // session: meta-tools injected only in the main session
        // (agent / skill / addTools)
        const session: ToolEntry[] = workspace.sessionRegistry
            .getListingTools()
            .map((t) =>
                toEntry(t, "session", computeVisible(t.name), policy, resolveExt, scopeKind),
            );

        // addTools is also session-scoped, but it is constructed per-session
        // in attachedSession (not in sessionRegistry), so the listing must add
        // it explicitly. Its real description is a getter that reflects live
        // registry state; here we surface a static summary. Subagents get it
        // too when their profile leaves something loadable, bounded by the
        // tools that profile declared.
        session.push({
            name: "addTools",
            label: "addTools",
            description:
                "Load additional deferred tools by name on demand. The current set of loadable tools is listed in the system prompt's <deferred_tools> section. A subagent may only load tools its profile declares.",
            category: "session",
            inputSchema: addToolsSchema,
            availableInSubagent: true,
            loading: "always",
        });

        // Deferred: core, extension, or MCP tools registered via the workspace's
        // deferred-tool registry. They live separately from `workspace.tools`
        // because they are loaded lazily (or eagerly for "always") — UI
        // surfaces both here so users can see what is reachable, alongside
        // the static toolset.
        const registry = workspace.toolRegistry;
        await registry?.prepare?.();
        const deferredEntries: ToolEntry[] = registry
            ? (
                  await Promise.all(
                      registry
                          .listCandidates()
                          .map(async (candidate): Promise<ToolEntry | undefined> => {
                              try {
                                  const tool = await candidate.load();
                                  return {
                                      ...toEntry(
                                          tool,
                                          candidate.source === "builtin"
                                              ? "builtin"
                                              : candidate.source === "mcp"
                                                ? "mcp"
                                                : "external",
                                          computeVisible(candidate.name),
                                          policy,
                                          resolveExt,
                                          scopeKind,
                                      ),
                                      source: candidate.source,
                                      loading: candidate.loading,
                                  };
                              } catch (error) {
                                  log.warn(
                                      `failed to load candidate "${candidate.name}" from ${candidate.source}: ${error instanceof Error ? error.message : String(error)}`,
                                  );
                                  return undefined;
                              }
                          }),
                  )
              ).filter((entry): entry is ToolEntry => entry !== undefined)
            : [];

        return { tools: [...builtin, ...external, ...deferredEntries, ...session] };
    });
}
