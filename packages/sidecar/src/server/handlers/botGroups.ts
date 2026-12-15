/**
 * botGroups.* and botTemplates.* RPC handlers.
 */

import { registerServiceMethod } from "../methodRegistry.ts";

export function registerBotGroupHandlers(): void {
    registerServiceMethod("botGroupsList", "botGroups", ({ service }) => service.list());
    registerServiceMethod("botGroupsGet", "botGroups", ({ service, params }) =>
        service.get(params.groupId),
    );
    registerServiceMethod(
        "botGroupsCreate",
        "botGroups",
        ({ service, params }) => service.create(params),
        { command: true },
    );
    registerServiceMethod(
        "botGroupsUpdate",
        "botGroups",
        ({ service, params }) => service.update(params),
        { command: true },
    );
    registerServiceMethod(
        "botGroupsDelete",
        "botGroups",
        ({ service, params }) => service.delete(params.groupId),
        { command: true },
    );
    registerServiceMethod("botGroupsHistory", "botGroups", ({ service, params }) =>
        service.history(params),
    );
    registerServiceMethod(
        "botGroupsSend",
        "botGroups",
        ({ service, params }) => service.send(params),
        { command: true },
    );
    registerServiceMethod(
        "botGroupsAbort",
        "botGroups",
        ({ service, params }) => service.abort(params.groupId, params.botId),
        { command: true },
    );

    registerServiceMethod("botTemplatesList", "botTemplates", ({ service }) => service.list());
    registerServiceMethod(
        "botTemplatesSaveFromBot",
        "botTemplates",
        ({ service, params }) => service.saveFromBot(params),
        { command: true },
    );
    registerServiceMethod(
        "botTemplatesImportDir",
        "botTemplates",
        ({ service, params }) => service.importDir(params),
        { command: true },
    );
    registerServiceMethod(
        "botTemplatesDelete",
        "botTemplates",
        ({ service, params }) => service.delete(params.templateId),
        { command: true },
    );
}
