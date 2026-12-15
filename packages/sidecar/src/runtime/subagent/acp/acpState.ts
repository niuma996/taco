/**
 * Durable mapping from a Taco child session to its native ACP session. Mirrors
 * CodexState: written when the agent hands out its session id, read back to
 * validate a resume before the engine spawns the process again.
 */

import { createHash } from "node:crypto";
import type { AcpAgentConfig } from "../../../agents/types.ts";
import { harnessContext } from "../../../lib/harnessContext.ts";
import type { Session } from "../../pi/types.ts";
import { value } from "../../pi/values.ts";

export interface AcpState {
    /** Session id the agent returned from session/new. */
    acpSessionId: string;
    cwd: string;
    profileIdentity: string;
    /** Protocol version the agent negotiated, so a resume can refuse an agent upgrade. */
    protocolVersion: number;
    /** Agent-reported name, for diagnostics only. */
    agentName?: string;
}

const ACP_STATE = value<AcpState>("taco.acp.session");

export async function readAcpState(session: Session): Promise<AcpState | undefined> {
    const raw = (await session.getValue(ACP_STATE, harnessContext))?.value;
    if (!raw || typeof raw !== "object") return undefined;
    const state = raw as Partial<AcpState>;
    if (
        typeof state.acpSessionId !== "string" ||
        state.acpSessionId.trim() === "" ||
        typeof state.cwd !== "string" ||
        typeof state.profileIdentity !== "string" ||
        typeof state.protocolVersion !== "number"
    ) {
        return undefined;
    }
    return state as AcpState;
}

export async function writeAcpState(session: Session, state: AcpState): Promise<void> {
    await session.setValue(ACP_STATE, state, harnessContext);
}

/**
 * Stable identity for the profile options that a native resume must not
 * mutate. Hashed as a whole: env values and MCP headers may carry secrets and
 * must not land in the session store verbatim. Compared by equality only.
 */
export function acpProfileIdentity(
    agentType: string,
    config: AcpAgentConfig | undefined,
    rolePrompt?: string,
): string {
    const identity = {
        agentType,
        command: config?.command ?? null,
        args: config?.args ?? [],
        env: config?.env ?? {},
        model: config?.model ?? null,
        permissions: config?.permissions ?? "read-only",
        mcpServers: config?.mcpServers ?? [],
        rolePrompt: rolePrompt ?? null,
    };
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
