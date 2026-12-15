/**
 * RPC contract rows — bots.* — first-class bot lifecycle and profile management.
 */

import type {
    BotChannelsDeleteBindingResult,
    BotChannelsListBindingsResult,
    BotChannelsSetBindingResult,
    BotsCreateResult,
    BotsDeleteResult,
    BotsGetResult,
    BotsListResult,
    BotsOnboardResult,
    BotsUpdateResult,
} from "../bots.js";
import {
    botChannelsDeleteBindingSchema,
    botChannelsListBindingsSchema,
    botChannelsSetBindingSchema,
    botsCreateSchema,
    botsDeleteSchema,
    botsGetSchema,
    botsListSchema,
    botsOnboardSchema,
    botsUpdateSchema,
} from "../schemas/bots.js";
import { domainContract, domainMethods, domainSchemas, row } from "./types.js";

const botsRows = {
    botsList: row<BotsListResult>()("bots.list", "process", botsListSchema),
    botsGet: row<BotsGetResult>()("bots.get", "process", botsGetSchema),
    botsCreate: row<BotsCreateResult>()("bots.create", "process", botsCreateSchema),
    botsUpdate: row<BotsUpdateResult>()("bots.update", "process", botsUpdateSchema),
    botsDelete: row<BotsDeleteResult>()("bots.delete", "process", botsDeleteSchema),
    botsOnboard: row<BotsOnboardResult>()("bots.onboard", "process", botsOnboardSchema),
    botChannelsListBindings: row<BotChannelsListBindingsResult>()(
        "botChannels.listBindings",
        "process",
        botChannelsListBindingsSchema,
    ),
    botChannelsSetBinding: row<BotChannelsSetBindingResult>()(
        "botChannels.setBinding",
        "process",
        botChannelsSetBindingSchema,
    ),
    botChannelsDeleteBinding: row<BotChannelsDeleteBindingResult>()(
        "botChannels.deleteBinding",
        "process",
        botChannelsDeleteBindingSchema,
    ),
};

export const botsMethods = domainMethods(botsRows);
export const botsContract = domainContract(botsRows);
export const botsSchemas = domainSchemas(botsRows);
