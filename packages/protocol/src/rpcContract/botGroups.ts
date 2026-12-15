/**
 * RPC contract rows — botGroups.* and botTemplates.*.
 */

import type {
    BotGroupsAbortResult,
    BotGroupsCreateResult,
    BotGroupsDeleteResult,
    BotGroupsGetResult,
    BotGroupsHistoryResult,
    BotGroupsListResult,
    BotGroupsSendResult,
    BotGroupsUpdateResult,
    BotTemplatesDeleteResult,
    BotTemplatesImportDirResult,
    BotTemplatesListResult,
    BotTemplatesSaveFromBotResult,
} from "../botGroups.js";
import {
    botGroupsAbortSchema,
    botGroupsCreateSchema,
    botGroupsDeleteSchema,
    botGroupsGetSchema,
    botGroupsHistorySchema,
    botGroupsListSchema,
    botGroupsSendSchema,
    botGroupsUpdateSchema,
    botTemplatesDeleteSchema,
    botTemplatesImportDirSchema,
    botTemplatesListSchema,
    botTemplatesSaveFromBotSchema,
} from "../schemas/botGroups.js";
import { domainContract, domainMethods, domainSchemas, row } from "./types.js";

const botGroupRows = {
    botGroupsList: row<BotGroupsListResult>()("botGroups.list", "process", botGroupsListSchema),
    botGroupsGet: row<BotGroupsGetResult>()("botGroups.get", "process", botGroupsGetSchema),
    botGroupsCreate: row<BotGroupsCreateResult>()(
        "botGroups.create",
        "process",
        botGroupsCreateSchema,
    ),
    botGroupsUpdate: row<BotGroupsUpdateResult>()(
        "botGroups.update",
        "process",
        botGroupsUpdateSchema,
    ),
    botGroupsDelete: row<BotGroupsDeleteResult>()(
        "botGroups.delete",
        "process",
        botGroupsDeleteSchema,
    ),
    botGroupsHistory: row<BotGroupsHistoryResult>()(
        "botGroups.history",
        "process",
        botGroupsHistorySchema,
    ),
    botGroupsSend: row<BotGroupsSendResult>()("botGroups.send", "process", botGroupsSendSchema),
    botGroupsAbort: row<BotGroupsAbortResult>()("botGroups.abort", "process", botGroupsAbortSchema),
    botTemplatesList: row<BotTemplatesListResult>()(
        "botTemplates.list",
        "process",
        botTemplatesListSchema,
    ),
    botTemplatesSaveFromBot: row<BotTemplatesSaveFromBotResult>()(
        "botTemplates.saveFromBot",
        "process",
        botTemplatesSaveFromBotSchema,
    ),
    botTemplatesImportDir: row<BotTemplatesImportDirResult>()(
        "botTemplates.importDir",
        "process",
        botTemplatesImportDirSchema,
    ),
    botTemplatesDelete: row<BotTemplatesDeleteResult>()(
        "botTemplates.delete",
        "process",
        botTemplatesDeleteSchema,
    ),
};

export const botGroupsMethods = domainMethods(botGroupRows);
export const botGroupsContract = domainContract(botGroupRows);
export const botGroupsSchemas = domainSchemas(botGroupRows);
