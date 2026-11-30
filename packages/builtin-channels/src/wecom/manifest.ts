/**
 * WeCom (企业微信) aibot channel manifest. Same conservative length budget as
 * wechat — verify against the aibot markdown content cap on bump; 2048 is the
 * well-tested envelope used by channelReply's chunker.
 */
import { CHANNEL_NAME_WECOM } from "../channelNames.ts";
import type { ChannelManifest } from "../contract.ts";

const WECOM_MAX_MESSAGE_LENGTH = 2048;

export const wecomChannelManifest: ChannelManifest = {
    name: CHANNEL_NAME_WECOM,
    version: "0.1.1",
    description:
        "WeCom (企业微信) smart-bot channel over the official aibot WebSocket SDK. Bind by pasting botId + secret from the admin console (no QR flow). Requires the optional @wecom/aibot-node-sdk dependency.",
    bindMode: "credentials",
    optionalSdk: { name: "@wecom/aibot-node-sdk", version: "1.0.7" },
    credentialsSchema: {
        type: "object",
        description: "Paste the botId and secret from the WeCom admin console (智能机器人).",
        "x-i18n": {
            zh: {
                description: "请填入企业微信智能机器人后台的 botId 与 secret。",
            },
        },
        required: ["botId", "secret"],
        properties: {
            botId: {
                type: "string",
                title: "WeCom botId",
                description: "bot id",
                "x-i18n": {
                    zh: {
                        title: "企业微信 botId",
                        description: "机器人 ID",
                    },
                },
            },
            secret: {
                type: "string",
                title: "WeCom secret",
                description: "secret",
                format: "password",
                writeOnly: true,
                "x-i18n": {
                    zh: {
                        title: "企业微信 secret",
                        description: "密钥",
                    },
                },
            },
        },
    },
    capabilities: {
        maxMessageLength: WECOM_MAX_MESSAGE_LENGTH,
        maxAttachmentBytes: 48 * 1024 * 1024,
        requiresPersistentProcess: true,
        approvalButton: false,
        supportsRetry: true,
    },
};
