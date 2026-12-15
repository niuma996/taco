import { asSessionId } from "@taco-ai/protocol";
import type { AgentDefinition } from "../../../agents/types.ts";
import { uuidv7 } from "../../pi/values.ts";
import type { ClaudeCodeCommunicationTools } from "../claudeCode/claudeCodeCommunication.ts";
import {
    readClaudeCodeState,
    runClaudeCodeSubagent,
    writeClaudeCodeState,
} from "../claudeCode/claudeCodeRunner.ts";
import {
    type ClaudeAgentSdk,
    type ClaudeExecutableLookup,
    findClaudeExecutable,
    loadClaudeAgentSdk,
} from "../claudeCode/claudeCodeSdk.ts";
import {
    type AgentEngine,
    type EngineRunRequest,
    filterCommunicationToolNames,
    type NativeEngineDeps,
    resolveAllowedEngineCwd,
} from "./types.ts";

export interface ClaudeCodeEngineDeps extends NativeEngineDeps {
    readonly getAllowedCwds: () => readonly string[];
    readonly loadClaudeCodeSdk?: () => Promise<ClaudeAgentSdk>;
    readonly findClaudeCode?: () => ClaudeExecutableLookup;
}

export function createClaudeCodeEngine(deps: ClaudeCodeEngineDeps): AgentEngine {
    return {
        runtime: "claude-code",
        capabilities: { forkContext: false, delivery: "nextTurn", workLane: false },
        async preflight(def: AgentDefinition): Promise<void> {
            await resolveClaudeCodeCwd(deps, def.cwd, def.agentType);
            const executable = (deps.findClaudeCode ?? findClaudeExecutable)();
            if ("problem" in executable) throw new Error(executable.problem);
        },
        run: (args) => runClaudeCode(deps, args),
    };
}

async function runClaudeCode(deps: ClaudeCodeEngineDeps, args: EngineRunRequest) {
    let cwd: string;
    try {
        cwd = await resolveClaudeCodeCwd(deps, args.claudeCodeCwd, args.agentType);
    } catch (error) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText: error instanceof Error ? error.message : String(error),
        };
    }
    const native = args.resume
        ? await deps.registry.withSession(args.childSessionId, readClaudeCodeState)
        : undefined;
    if (args.resume && !native) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText:
                "This Claude Code session cannot be resumed: its native session mapping was not saved. Create a fresh agent explicitly.",
        };
    }

    if (
        native &&
        (native.cwd !== cwd ||
            native.configDir !== process.env.CLAUDE_CONFIG_DIR ||
            JSON.stringify(native.tools) !== JSON.stringify(args.claudeCodeTools) ||
            native.permissionMode !== args.permissionMode)
    ) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText:
                "Claude Code continuation requires the original cwd, storage environment, tools and permission mode. The profile changed; create a new agent explicitly.",
        };
    }

    const communicationNames = filterCommunicationToolNames(args.claudeCodeTools);
    const nativeTools = args.claudeCodeTools?.filter(
        (name) =>
            ![
                "chatToAgent",
                "listAgentSessions",
                "mcp__taco__chatToAgent",
                "mcp__taco__listAgentSessions",
            ].includes(name),
    );

    return runClaudeCodeSubagent({
        subSessionId: args.childSessionId,
        resumeSessionId: native?.nativeSessionId,
        onSessionId: (nativeSessionId) =>
            deps.registry.withSession(args.childSessionId, (session) =>
                writeClaudeCodeState(session, {
                    nativeSessionId,
                    cwd,
                    configDir: process.env.CLAUDE_CONFIG_DIR,
                    tools: args.claudeCodeTools,
                    permissionMode: args.permissionMode,
                }),
            ),
        onInputReady: (input) => deps.conversation.setInput(args.childSessionId, input),
        ...(communicationNames.length
            ? {
                  communicationTools: createClaudeCommunicationTools(
                      deps,
                      args,
                      communicationNames,
                  ),
              }
            : {}),
        agentType: args.agentType,
        prompt: args.prompt,
        rolePrompt: args.rolePrompt,
        maxTurns: args.maxTurns,
        tools: nativeTools,
        permissionMode: args.permissionMode,
        cwd,
        abortController: args.abortController,
        onUpdate: args.onUpdate,
        loadSdk: deps.loadClaudeCodeSdk ?? loadClaudeAgentSdk,
        findExecutable: deps.findClaudeCode ?? findClaudeExecutable,
        appendMessages: (messages) => deps.appendMessages(args.childSessionId, messages),
    });
}

function resolveClaudeCodeCwd(
    deps: ClaudeCodeEngineDeps,
    requested: string | undefined,
    agentType: string,
): Promise<string> {
    const path = requested ?? deps.executionCwd();
    return resolveAllowedEngineCwd(requested, deps.executionCwd(), deps.getAllowedCwds(), {
        notDirectory: () =>
            `agent type "${agentType}" is set to run in ${path}, which is not an ` +
            "existing directory. Ask the user to fix the subagent's directory in its settings.",
        outsideAllowedRoots: (candidate) =>
            `Claude Code cwd must be inside the workspace directory or one of its associated directories: ${candidate}`,
    });
}

function createClaudeCommunicationTools(
    deps: ClaudeCodeEngineDeps,
    args: EngineRunRequest,
    allowedNames: readonly ("chatToAgent" | "listAgentSessions")[],
): ClaudeCodeCommunicationTools {
    return {
        allowedNames,
        chat: (input) =>
            deps.conversation.chat(args.childSessionId, {
                ...input,
                subSessionId: asSessionId(input.subSessionId),
                parentToolCallId: `cc-message:${uuidv7()}`,
            }),
        list: () => deps.conversation.list(args.childSessionId),
    };
}
