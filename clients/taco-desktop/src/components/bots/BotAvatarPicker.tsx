/**
 * BotAvatarPicker — lets the user customize a procedural `morph:<shape>:<color>`
 * avatar (with interactive 4-state live preview) or upload a local raster image
 * (center-cropped and resized to a 128×128 data URL).
 */

import type { BotLiveState } from "@taco-ai/protocol";
import { RotateCcw, Upload } from "lucide-react";
import { type ChangeEvent, useRef, useState } from "react";
import { useT } from "../../i18n/useI18n";
import {
    AVATAR_COLORS,
    AVATAR_SHAPES,
    type AvatarColorId,
    type AvatarShapeId,
    avatarColorVar,
    DEFAULT_BOT_AVATAR_IDENTITY,
    parseBotAvatarIdentity,
    serializeBotAvatarIdentity,
} from "../../lib/botAvatar";
import { Button } from "../ui/Button";
import { BotAvatar, isBotAvatarImage } from "./BotAvatar";

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const AVATAR_CANVAS_PX = 128;

const PREVIEW_STATES: readonly BotLiveState[] = ["idle", "thinking", "speaking", "error"];

const STATE_LABEL_KEYS = {
    idle: "bots.avatarState.idle",
    thinking: "bots.avatarState.thinking",
    speaking: "bots.avatarState.speaking",
    error: "bots.avatarState.error",
} as const satisfies Record<BotLiveState, string>;

const SHAPE_LABEL_KEYS = {
    orb: "bots.avatarShape.orb",
    squircle: "bots.avatarShape.squircle",
    pebble: "bots.avatarShape.pebble",
    capsule: "bots.avatarShape.capsule",
    triangle: "bots.avatarShape.triangle",
    hexagon: "bots.avatarShape.hexagon",
    cloud: "bots.avatarShape.cloud",
    droplet: "bots.avatarShape.droplet",
} as const satisfies Record<AvatarShapeId, string>;

const COLOR_LABEL_KEYS = {
    ink: "bots.avatarColor.ink",
    frost: "bots.avatarColor.frost",
    aurora: "bots.avatarColor.aurora",
    amber: "bots.avatarColor.amber",
    ember: "bots.avatarColor.ember",
    plum: "bots.avatarColor.plum",
    slate: "bots.avatarColor.slate",
    snow: "bots.avatarColor.snow",
} as const satisfies Record<AvatarColorId, string>;

export interface BotAvatarPickerProps {
    readonly value: string;
    readonly name: string;
    readonly isMaster?: boolean;
    readonly disabled?: boolean;
    readonly onChange: (next: string) => void;
}

/** Center-crop an image file into a compact 128×128 data URL suitable for `bot.json`. */
async function processAvatarImage(file: File): Promise<string> {
    const rawDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result === "string") resolve(reader.result);
            else reject(new Error("failed to read image file"));
        };
        reader.onerror = () => reject(reader.error ?? new Error("failed to read image file"));
        reader.readAsDataURL(file);
    });

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("invalid image file"));
        el.src = rawDataUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_CANVAS_PX;
    canvas.height = AVATAR_CANVAS_PX;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas 2d context unavailable");

    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
    const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
    ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_CANVAS_PX, AVATAR_CANVAS_PX);

    // Prefer compact WebP; fall back to PNG if the WebView doesn't encode WebP.
    const webp = canvas.toDataURL("image/webp", 0.85);
    if (webp.startsWith("data:image/webp;base64,")) return webp;
    return canvas.toDataURL("image/png");
}

export function BotAvatarPicker({
    value,
    name,
    isMaster,
    disabled,
    onChange,
}: BotAvatarPickerProps) {
    const { t } = useT();
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const [uploadError, setUploadError] = useState<string | null>(null);
    const [uploading, setUploading] = useState(false);
    const [previewState, setPreviewState] = useState<BotLiveState>("idle");

    const parsedIdentity = parseBotAvatarIdentity(value);
    const activeIdentity = parsedIdentity ?? DEFAULT_BOT_AVATAR_IDENTITY;
    const hasUploadedImage = isBotAvatarImage(value);

    const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file) return;
        setUploadError(null);
        if (!file.type.startsWith("image/")) {
            setUploadError(t("bots.avatarInvalidType"));
            return;
        }
        if (file.size > MAX_UPLOAD_BYTES) {
            setUploadError(t("bots.avatarTooLarge"));
            return;
        }
        setUploading(true);
        try {
            const dataUrl = await processAvatarImage(file);
            onChange(dataUrl);
        } catch {
            setUploadError(t("bots.avatarUploadFailed"));
        } finally {
            setUploading(false);
        }
    };

    const selectShape = (shape: AvatarShapeId) => {
        setUploadError(null);
        onChange(serializeBotAvatarIdentity({ shape, color: activeIdentity.color }));
    };

    const selectColor = (color: AvatarColorId) => {
        setUploadError(null);
        onChange(serializeBotAvatarIdentity({ shape: activeIdentity.shape, color }));
    };

    return (
        <div className="bot-avatar-picker">
            <div className="bot-avatar-picker__preview">
                <BotAvatar
                    bot={{ name: name || "?", avatar: value || undefined, isMaster }}
                    size="lg"
                    liveState={parsedIdentity ? previewState : undefined}
                    forceAnimate={Boolean(parsedIdentity)}
                />
                <div className="bot-avatar-picker__actions">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="bot-avatar-picker__file"
                        onChange={(e) => void handleFileChange(e)}
                        disabled={disabled || uploading}
                        tabIndex={-1}
                    />
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={disabled || uploading}
                    >
                        <Upload size={13} aria-hidden="true" />
                        <span>{t("bots.avatarUpload")}</span>
                    </Button>
                    {value && (
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                                setUploadError(null);
                                onChange("");
                            }}
                            disabled={disabled || uploading}
                        >
                            <RotateCcw size={13} aria-hidden="true" />
                            <span>{t("bots.avatarReset")}</span>
                        </Button>
                    )}
                </div>
            </div>

            {hasUploadedImage && (
                <p className="bot-avatar-picker__hint">{t("bots.avatarUploadActive")}</p>
            )}

            {parsedIdentity && (
                <fieldset className="bot-avatar-picker__section">
                    <legend className="bot-avatar-picker__label">
                        {t("bots.avatarPreviewState")}
                    </legend>
                    <div className="bot-avatar-picker__states">
                        {PREVIEW_STATES.map((state) => {
                            const selected = previewState === state;
                            return (
                                <button
                                    key={state}
                                    type="button"
                                    className={`bot-avatar-picker__state-btn${selected ? " is-selected" : ""}`}
                                    aria-pressed={selected}
                                    disabled={disabled}
                                    onClick={() => setPreviewState(state)}
                                >
                                    {t(STATE_LABEL_KEYS[state])}
                                </button>
                            );
                        })}
                    </div>
                </fieldset>
            )}

            <fieldset className="bot-avatar-picker__section">
                <legend className="bot-avatar-picker__label">{t("bots.avatarShapeLabel")}</legend>
                <div className="bot-avatar-picker__presets">
                    {AVATAR_SHAPES.map((shape) => {
                        const selected = Boolean(
                            parsedIdentity && parsedIdentity.shape === shape.id,
                        );
                        const tileValue = serializeBotAvatarIdentity({
                            shape: shape.id,
                            color: activeIdentity.color,
                        });
                        return (
                            <button
                                key={shape.id}
                                type="button"
                                className={`bot-avatar-picker__option${selected ? " is-selected" : ""}`}
                                aria-pressed={selected}
                                aria-label={t(SHAPE_LABEL_KEYS[shape.id])}
                                title={t(SHAPE_LABEL_KEYS[shape.id])}
                                disabled={disabled}
                                onClick={() => selectShape(shape.id)}
                            >
                                <BotAvatar bot={{ name, avatar: tileValue }} size="md" />
                            </button>
                        );
                    })}
                </div>
            </fieldset>

            <fieldset className="bot-avatar-picker__section">
                <legend className="bot-avatar-picker__label">{t("bots.avatarColorLabel")}</legend>
                <div className="bot-avatar-picker__colors">
                    {AVATAR_COLORS.map((entry) => {
                        const selected = Boolean(
                            parsedIdentity && parsedIdentity.color === entry.id,
                        );
                        return (
                            <button
                                key={entry.id}
                                type="button"
                                className={`bot-avatar-picker__swatch${selected ? " is-selected" : ""}`}
                                aria-pressed={selected}
                                aria-label={t(COLOR_LABEL_KEYS[entry.id])}
                                title={t(COLOR_LABEL_KEYS[entry.id])}
                                disabled={disabled}
                                onClick={() => selectColor(entry.id)}
                            >
                                <span
                                    className="bot-avatar-picker__swatch-dot"
                                    style={{ background: avatarColorVar(entry.id) }}
                                />
                            </button>
                        );
                    })}
                </div>
            </fieldset>

            {uploadError && (
                <p className="bot-modal-error" role="alert">
                    {uploadError}
                </p>
            )}
        </div>
    );
}
