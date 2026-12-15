/**
 * bots.* RPC handlers — first-class bot CRUD (list / get / create / update / delete).
 */

import { registerServiceMethod } from "../methodRegistry.ts";

export function registerBotsHandlers(): void {
    registerServiceMethod("botsList", "bots", ({ service, params }) => service.list(params));
    registerServiceMethod("botsGet", "bots", ({ service, params }) => service.get(params.botId));
    registerServiceMethod("botsCreate", "bots", ({ service, params }) => service.create(params), {
        command: true,
    });
    registerServiceMethod("botsUpdate", "bots", ({ service, params }) => service.update(params), {
        command: true,
    });
    registerServiceMethod("botsDelete", "bots", ({ service, params }) => service.delete(params), {
        command: true,
    });
    registerServiceMethod("botsOnboard", "bots", ({ service, params }) => service.onboard(params), {
        command: true,
    });

    const botChannels = { serviceLabel: "bot channel bridge unavailable" } as const;
    registerServiceMethod(
        "botChannelsListBindings",
        "botChannels",
        ({ service, params }) => service.listBindings(params),
        botChannels,
    );
    registerServiceMethod(
        "botChannelsSetBinding",
        "botChannels",
        ({ service, params }) => service.setBinding(params),
        { ...botChannels, command: true },
    );
    registerServiceMethod(
        "botChannelsDeleteBinding",
        "botChannels",
        ({ service, params }) => service.deleteBinding(params),
        { ...botChannels, command: true },
    );
}
