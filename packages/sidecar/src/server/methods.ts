/**
 * Method registration entry point — wires per-domain handlers together.
 *
 * Registry storage/types live in methodRegistry.ts; per-domain handlers live
 * in handlers/*.ts. This file exposes registerBuiltinMethods(), called once
 * by SidecarServer before startup to fan out to each domain's register*Handlers().
 */

import { registerAgentsHandlers } from "./handlers/agents.ts";
import { registerArtifactHandlers } from "./handlers/artifact.ts";
import { registerAttachmentHandlers } from "./handlers/attachment.ts";
import { registerBotGroupHandlers } from "./handlers/botGroups.ts";
import { registerBotsHandlers } from "./handlers/bots.ts";
import { registerCatalogHandlers } from "./handlers/catalog.ts";
import { registerChannelsHandlers } from "./handlers/channels.ts";
import { registerCheckpointsHandlers } from "./handlers/checkpoints.ts";
import { registerCommandPermissionHandlers } from "./handlers/commandPermission.ts";
import { registerConfigHandlers } from "./handlers/config.ts";
import { registerExtensionsHandlers } from "./handlers/extensions.ts";
import { registerGitHandlers } from "./handlers/git.ts";
import { registerImPolicyHandlers } from "./handlers/imPolicy.ts";
import { registerInitializeHandler } from "./handlers/initialize.ts";
import { registerJobsHandlers } from "./handlers/jobs.ts";
import { registerMcpHandlers } from "./handlers/mcp.ts";
import { registerMemoryHandlers } from "./handlers/memory.ts";
import { registerProviderModelsHandlers } from "./handlers/providerModels.ts";
import { registerProviderTestHandlers } from "./handlers/providerTest.ts";
import { registerSessionLifecycleHandlers } from "./handlers/sessionLifecycle.ts";
import { registerSessionReadHandlers } from "./handlers/sessionRead.ts";
import { registerSessionRuntimeHandlers } from "./handlers/sessionRuntime.ts";
import { registerSessionTurnHandlers } from "./handlers/sessionTurn.ts";
import { registerSettingsHandlers } from "./handlers/settings.ts";
import { registerSkillsHandlers } from "./handlers/skills.ts";
import { registerSubagentHandlers } from "./handlers/subagent.ts";
import { registerToolsHandlers } from "./handlers/tools.ts";
import { registerWorkHandlers } from "./handlers/work.ts";
import { registerWorkspaceHandlers } from "./handlers/workspace.ts";

/** Builtin method registration entry — called once by SidecarServer before startup */
export function registerBuiltinMethods(): void {
    // Process-level bootstrap must register first so `initialize` is in the
    // registry before any workspace/session method. The dispatch guard still
    // rejects non-`initialize` calls until the handshake completes, but having
    // the method name in `listRegisteredMethods()` is required for the
    // `initialize` response to advertise it.
    registerInitializeHandler();
    registerWorkspaceHandlers();
    registerGitHandlers();
    registerCommandPermissionHandlers();
    registerSessionLifecycleHandlers();
    registerSessionReadHandlers();
    registerSessionTurnHandlers();
    registerAttachmentHandlers();
    registerArtifactHandlers();
    registerSessionRuntimeHandlers();
    registerSubagentHandlers();
    registerCatalogHandlers();
    registerSettingsHandlers();
    registerConfigHandlers();
    registerExtensionsHandlers();
    registerChannelsHandlers();
    registerBotsHandlers();
    registerBotGroupHandlers();
    registerImPolicyHandlers();
    registerAgentsHandlers();
    registerToolsHandlers();
    registerSkillsHandlers();
    registerMemoryHandlers();
    registerCheckpointsHandlers();
    registerProviderModelsHandlers();
    registerProviderTestHandlers();
    // jobs.* uses the process-scoped JobsControl via ServerRpcSurface.jobs.
    registerJobsHandlers();
    registerMcpHandlers();
    registerWorkHandlers();
}
