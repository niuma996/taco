/**
 * Public entrypoint for the procedural bot avatar engine wrapper.
 */

export {
    assignDistinctBotAvatars,
    type BotAvatarIdentity,
    DEFAULT_BOT_AVATAR_IDENTITY,
    parseBotAvatarIdentity,
    pickDefaultBotAvatar,
    serializeBotAvatarIdentity,
} from "./identity";
export {
    AVATAR_COLORS,
    type AvatarColorId,
    avatarColorVar,
    DEFAULT_AVATAR_COLOR,
} from "./palette";
export { AvatarAnimationScheduler, avatarAnimationScheduler } from "./scheduler";
export {
    AVATAR_SHAPES,
    type AvatarShapeId,
    DEFAULT_AVATAR_SHAPE,
    resolveAvatarShape,
} from "./shapes";
export {
    cssColorToHex,
    resolveAvatarThemeColors,
    subscribeAvatarThemeChange,
} from "./themeColors";
