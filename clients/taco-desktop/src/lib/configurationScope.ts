import type { AgentEntry, CatalogScope, SkillEntry } from "@taco-ai/protocol";

/** Source layers are independent of filesystem or IM target selection. */
export type ConfigurationScope = "effective" | CatalogScope;
export type ConfigurationScopeVariant = "catalog" | "runtime" | "target";

export function filterAgentScope<T extends Pick<AgentEntry, "scope" | "source" | "associatedDir">>(
    agents: readonly T[],
    scope: ConfigurationScope,
    associatedDir?: string,
): T[] {
    if (scope === "builtin") return agents.filter((agent) => agent.source === "builtin");
    if (scope === "global" || scope === "workspace" || scope === "associated") {
        return agents.filter(
            (agent) =>
                agent.scope === scope &&
                (scope !== "associated" ||
                    associatedDir === undefined ||
                    agent.associatedDir === associatedDir),
        );
    }
    return [...agents];
}

export function filterSkillScope<T extends Pick<SkillEntry, "scope" | "source" | "associatedDir">>(
    skills: readonly T[],
    scope: ConfigurationScope,
    associatedDir?: string,
): T[] {
    if (scope === "builtin") return skills.filter((skill) => skill.source === "builtin");
    if (scope === "global" || scope === "workspace" || scope === "associated") {
        return skills.filter(
            (skill) =>
                skill.scope === scope &&
                (scope !== "associated" ||
                    associatedDir === undefined ||
                    skill.associatedDir === associatedDir),
        );
    }
    return [...skills];
}

/** Put the directory opened from the associations dialog first, for new forms. */
export function prioritizeAssociatedDir(
    dirs: readonly string[],
    preferred: string | undefined,
): string[] {
    if (preferred === undefined || !dirs.includes(preferred)) return [...dirs];
    return [preferred, ...dirs.filter((dir) => dir !== preferred)];
}
