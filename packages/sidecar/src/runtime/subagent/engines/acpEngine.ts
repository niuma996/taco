import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { SessionId } from "@taco-ai/protocol";
import type { AgentDefinition } from "../../../agents/types.ts";
import { runAcpSubagent } from "../acp/acpRunner.ts";
import { type AcpState, acpProfileIdentity, readAcpState, writeAcpState } from "../acp/acpState.ts";
import {
    type AgentEngine,
    type EngineRunRequest,
    type NativeEngineDeps,
    resolveAllowedEngineCwd,
} from "./types.ts";

export interface AcpEngineDeps extends NativeEngineDeps {
    readonly getAllowedCwds: () => readonly string[];
    /** Returns a denial reason when the active workspace/session policy forbids external ACP runtimes. */
    readonly checkAcpAllowed?: (parentSessionId?: SessionId) => string | undefined;
}

export function createAcpEngine(deps: AcpEngineDeps): AgentEngine {
    return {
        runtime: "acp",
        capabilities: { forkContext: false, delivery: "afterRun", workLane: true },
        async preflight(def: AgentDefinition): Promise<void> {
            const denied = deps.checkAcpAllowed?.();
            if (denied !== undefined) throw new Error(denied);
            if (def.acp?.command === undefined || def.acp.command.trim() === "") {
                throw new Error("acp agents require a command to spawn (acp.command)");
            }
            await resolveAcpCwd(deps, def.acp.cwd);
        },
        run: (args) => runAcp(deps, args),
    };
}

async function runAcp(deps: AcpEngineDeps, args: EngineRunRequest) {
    const denied = deps.checkAcpAllowed?.(args.parentSessionId);
    if (denied !== undefined) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText: denied,
        };
    }
    let cwd: string;
    try {
        cwd = await resolveAcpCwd(deps, args.acpConfig?.cwd);
    } catch (error) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText: error instanceof Error ? error.message : String(error),
        };
    }
    if (args.acpConfig === undefined) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText: "acp agents require a command to spawn (acp.command)",
        };
    }
    const profileIdentity = acpProfileIdentity(args.agentType, args.acpConfig, args.rolePrompt);
    const native = args.resume
        ? await deps.registry.withSession(args.childSessionId, readAcpState)
        : undefined;
    if (args.resume && !native) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText:
                "This ACP session cannot be resumed because its native session mapping was not saved. Create a fresh agent explicitly.",
        };
    }
    if (
        native &&
        (native.cwd !== cwd ||
            native.profileIdentity !== profileIdentity ||
            native.protocolVersion !== PROTOCOL_VERSION)
    ) {
        return {
            subSessionId: args.childSessionId,
            isError: true,
            resultText:
                "ACP continuation requires the original cwd, protocol version, and profile options. Create a new agent explicitly.",
        };
    }
    const state: AcpState = native ?? {
        acpSessionId: "",
        cwd,
        profileIdentity,
        protocolVersion: PROTOCOL_VERSION,
    };

    deps.conversation.markRunning(args.childSessionId, args.executionId);
    return await runAcpSubagent({
        subSessionId: args.childSessionId,
        agentType: args.agentType,
        prompt: args.prompt,
        rolePrompt: args.rolePrompt,
        config: args.acpConfig,
        cwd,
        allowedRoots: deps.getAllowedCwds(),
        ...(native ? { resumeSessionId: native.acpSessionId } : {}),
        ...(native
            ? {}
            : {
                  onSessionId: async (
                      acpSessionId: string,
                      agentName?: string,
                      protocolVersion?: number,
                  ) =>
                      deps.registry.withSession(args.childSessionId, (session) =>
                          writeAcpState(session, {
                              ...state,
                              acpSessionId,
                              ...(protocolVersion !== undefined ? { protocolVersion } : {}),
                              ...(agentName !== undefined ? { agentName } : {}),
                          }),
                      ),
              }),
        abortController: args.abortController,
        onUpdate: args.onUpdate,
        appendMessages: (messages) => deps.appendMessages(args.childSessionId, messages),
    });
}

function resolveAcpCwd(deps: AcpEngineDeps, requested?: string): Promise<string> {
    return resolveAllowedEngineCwd(requested, deps.executionCwd(), deps.getAllowedCwds(), {
        notDirectory: (path) => `ACP cwd is not an existing directory: ${path}`,
        outsideAllowedRoots: (candidate) =>
            `ACP cwd must be inside the workspace directory or one of its associated directories: ${candidate}`,
    });
}
