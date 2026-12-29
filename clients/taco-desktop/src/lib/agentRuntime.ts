import type { AgentRuntime } from "@taco-ai/protocol";

const RUNTIME_LABEL_KEYS: Record<AgentRuntime, string> = {
    standard: "agents.runtimeStandard",
    "claude-code": "agents.runtimeCc",
    codex: "agents.runtimeCodex",
    acp: "agents.runtimeAcp",
};

export function agentRuntimeLabelKey(runtime: AgentRuntime | undefined): string {
    return RUNTIME_LABEL_KEYS[runtime ?? "standard"];
}
