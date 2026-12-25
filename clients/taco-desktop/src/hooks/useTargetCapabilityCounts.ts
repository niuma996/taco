/**
 * useTargetCapabilityCounts — single React Query-backed source of truth for the
 * active target's effective Agents, Skills, Memory, and Tools counts.
 *
 * Reuses the exact `resourceQueryKey` tuples of `useAgentsPane`, `useSkillsPane`,
 * `useMemoryPane`, and `useToolsPane` so cache invalidations and mutations stay
 * automatically synchronized across SidebarConfigDock and ConfigModal.
 */

import { asWorkspaceId } from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import type { TacoClient } from "../lib/clients/tacoClient";
import { filterAgentScope, filterSkillScope } from "../lib/configurationScope";
import { jobsListQuery } from "../lib/queries/jobsQueries";
import { resourceQueryKey } from "../lib/queries/queryClient";
import { autoDisabled, isJobForTarget, jobDimension } from "../lib/scheduleModel";

export interface TargetCapabilityCounts {
    agents: number | null;
    skills: number | null;
    memory: number | null;
    tools: number | null;
    schedules: number | null;
    schedulesHasAlert: boolean;
    loading: boolean;
}

const CAPABILITY_STALE_MS = 30_000;

export function useTargetCapabilityCounts(
    client: TacoClient,
    targetCwd: string | undefined,
    enabled = true,
): TargetCapabilityCounts {
    const active = enabled && Boolean(targetCwd);

    const agentsQuery = useQuery({
        queryKey: resourceQueryKey(client, "agents", targetCwd, "effective"),
        enabled: active,
        retry: false,
        staleTime: CAPABILITY_STALE_MS,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.agentsList({ workspace: asWorkspaceId(targetCwd as string) });
        },
    });

    const skillsQuery = useQuery({
        queryKey: resourceQueryKey(client, "skills", targetCwd, "effective", undefined),
        enabled: active,
        retry: false,
        staleTime: CAPABILITY_STALE_MS,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.skillsList({ workspace: asWorkspaceId(targetCwd as string) });
        },
    });

    const memoryQuery = useQuery({
        queryKey: resourceQueryKey(client, "memory", targetCwd),
        enabled: active,
        retry: false,
        staleTime: CAPABILITY_STALE_MS,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.memoryList({ workspace: asWorkspaceId(targetCwd as string) });
        },
    });

    const toolsQuery = useQuery({
        queryKey: resourceQueryKey(client, "tools", targetCwd),
        enabled: active,
        retry: false,
        staleTime: CAPABILITY_STALE_MS,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.toolsList({ workspace: asWorkspaceId(targetCwd as string) });
        },
    });

    const jobsQuery = useQuery({
        ...jobsListQuery(client),
        enabled: active,
        staleTime: CAPABILITY_STALE_MS,
    });

    if (!active || !targetCwd) {
        return {
            agents: null,
            skills: null,
            memory: null,
            tools: null,
            schedules: null,
            schedulesHasAlert: false,
            loading: false,
        };
    }

    // The effective catalog keeps the definitions a higher-priority layer
    // overrides, so the count has to drop them: the sidebar number must mean
    // "definitions actually in effect".
    const agents = agentsQuery.data
        ? filterAgentScope(agentsQuery.data.agents, "effective").filter((agent) => !agent.shadowed)
              .length
        : null;
    const skills = skillsQuery.data
        ? filterSkillScope(skillsQuery.data.skills, "effective").filter((skill) => !skill.shadowed)
              .length
        : null;
    const memory = memoryQuery.data
        ? memoryQuery.data.enabled
            ? memoryQuery.data.topics.length
            : 0
        : null;
    const tools = toolsQuery.data ? toolsQuery.data.tools.length : null;
    const targetJobs = jobsQuery.data
        ? jobsQuery.data.filter(
              (job) => jobDimension(job) !== "builtin" && isJobForTarget(job, targetCwd),
          )
        : null;
    const schedules = targetJobs ? targetJobs.filter((job) => job.enabled).length : null;
    const schedulesHasAlert = targetJobs
        ? targetJobs.some((job) => autoDisabled(job) !== null)
        : false;
    const loading =
        agentsQuery.isPending ||
        skillsQuery.isPending ||
        memoryQuery.isPending ||
        toolsQuery.isPending ||
        jobsQuery.isPending;

    return { agents, skills, memory, tools, schedules, schedulesHasAlert, loading };
}
