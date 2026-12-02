/**
 * RPC contract rows — tools / agents / skills — the catalog read methods.
 *
 * Each method is declared once as a row (wire name, scope, params/result
 * types, schema); `rpcContract/index.ts` derives the `RPC` / `rpcContract` /
 * `rpcSchemas` tables from those rows.
 */

import {
    agentsContentSchema,
    agentsDeleteSchema,
    agentsInstallRuntimeSchema,
    agentsListSchema,
    agentsRuntimeStatusSchema,
    agentsWriteSchema,
    skillContentSchema,
    skillsDeleteSchema,
    skillsListSchema,
    skillsWriteSchema,
    toolsListSchema,
} from "../schemas/tools.js";
import type {
    AgentsContentResult,
    AgentsDeleteResult,
    AgentsInstallRuntimeResult,
    AgentsListResult,
    AgentsRuntimeStatusResult,
    AgentsWriteResult,
    SkillContentResult,
    SkillsDeleteResult,
    SkillsListResult,
    SkillsWriteResult,
    ToolsListResult,
} from "../tools.js";
import { domainContract, domainMethods, domainSchemas, row } from "./types.js";

const toolsRows = {
    toolsList: row<ToolsListResult>()("tools.list", "workspace", toolsListSchema),
    agentsList: row<AgentsListResult>()("agents.list", "workspace", agentsListSchema),
    agentsContent: row<AgentsContentResult>()("agents.content", "workspace", agentsContentSchema),
    agentsWrite: row<AgentsWriteResult>()("agents.write", "workspace", agentsWriteSchema),
    agentsDelete: row<AgentsDeleteResult>()("agents.delete", "workspace", agentsDeleteSchema),
    agentsRuntimeStatus: row<AgentsRuntimeStatusResult>()(
        "agents.runtimeStatus",
        "process",
        agentsRuntimeStatusSchema,
    ),
    agentsInstallRuntime: row<AgentsInstallRuntimeResult>()(
        "agents.installRuntime",
        "process",
        agentsInstallRuntimeSchema,
    ),
    skillsList: row<SkillsListResult>()("skills.list", "workspace", skillsListSchema),
    skillContent: row<SkillContentResult>()("skills.content", "workspace", skillContentSchema),
    skillsWrite: row<SkillsWriteResult>()("skills.write", "workspace", skillsWriteSchema),
    skillsDelete: row<SkillsDeleteResult>()("skills.delete", "workspace", skillsDeleteSchema),
};

export const toolsMethods = domainMethods(toolsRows);
export const toolsContract = domainContract(toolsRows);
export const toolsSchemas = domainSchemas(toolsRows);
