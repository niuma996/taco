/**
 * ChannelBindDialog — QR scan, pairing-code, or schema-driven credential prompt
 * for binding an IM channel.
 *
 * Driven by the channel type's `bindMode` / `credentialsSchema` and the channel's
 * pushed state: `awaiting_scan` renders the QR, `awaiting_verify_code` swaps in
 * the code input, and `connected` closes. The dialog holds no polling of its own.
 */
import type { ChannelStatusEntry, ChannelsBindCreds, ChannelTypeEntry } from "@taco-ai/protocol";
import { extensionConfigFields, extensionConfigText } from "@taco-ai/protocol";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useT, useUiLanguage } from "../i18n/useI18n";
import { Button } from "./ui/Button.tsx";
import { Callout } from "./ui/Callout.tsx";
import { FormField } from "./ui/FormField.tsx";
import { Modal } from "./ui/Modal.tsx";
import { TextInput } from "./ui/TextInput.tsx";

export interface ChannelBindDialogProps {
    open: boolean;
    channel: ChannelStatusEntry | null;
    channelType?: ChannelTypeEntry | null;
    /** Pane-level RPC error. Surfaced here too, or a failed bind would leave
     *  the dialog stuck on "connecting" with the reason only in the log. */
    error?: string | null;
    onSubmitVerifyCode: (requestId: string, code: string) => Promise<boolean>;
    /** Bind with pasted credentials; invoked for channels whose `bindMode` is
     *  `"credentials"`. The dialog decides when this fires — the controller
     *  only opens the dialog, never the RPC. */
    onBindCreds: (creds: ChannelsBindCreds) => void;
    onCancel: () => void;
}

export function ChannelBindDialog(props: ChannelBindDialogProps) {
    const { open, channel, channelType, error, onSubmitVerifyCode, onBindCreds, onCancel } = props;
    const { t } = useT();
    const locale = useUiLanguage();
    const inputRef = useRef<HTMLInputElement>(null);
    const formId = useId();
    const [code, setCode] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [credValues, setCredValues] = useState<Record<string, string>>({});
    const [credsSubmitted, setCredsSubmitted] = useState(false);

    const state = channel?.state;
    const requestId = channel?.requestId;

    const credentialSchema = channelType?.credentialsSchema;
    const credentialFields = useMemo(
        () => extensionConfigFields(credentialSchema).filter((field) => field.type === "string"),
        [credentialSchema],
    );

    // Reset the field when a new prompt arrives, so a rejected code is not
    // resubmitted verbatim on the retry.
    const [lastRequestId, setLastRequestId] = useState(requestId);
    if (requestId !== lastRequestId) {
        setLastRequestId(requestId);
        setCode("");
    }

    // Reset credential form whenever the dialog switches channels.
    const [lastChannelId, setLastChannelId] = useState(channel?.channelId);
    if (channel?.channelId !== lastChannelId) {
        setLastChannelId(channel?.channelId);
        setCredsSubmitted(false);
        setCredValues({});
    }

    const trimmed = code.trim();
    const canSubmit = trimmed.length > 0 && !submitting && requestId !== undefined;

    const isCredentialsChannel =
        channelType?.bindMode === "credentials" && credentialFields.length > 0;
    // Show the credential form until the user submits it. This covers both
    // first-time Bind (unbound) and Rebind (already connected) — for the latter
    // the user is here to change creds, and the boundHint auto-close below
    // would otherwise yank the dialog shut.
    const credsMode = isCredentialsChannel && !credsSubmitted;
    const canSubmitCreds = credentialFields.every(
        (field) => !field.required || Boolean(credValues[field.key]?.trim()),
    );
    const credsHint = credentialSchema
        ? extensionConfigText(credentialSchema, locale, "description")
        : "";

    // Bound → show a success line, then close.
    const isConnected = state === "connected";
    useEffect(() => {
        if (!isConnected) return;
        if (credsMode) return;
        const timer = window.setTimeout(onCancel, 900);
        return () => window.clearTimeout(timer);
    }, [isConnected, credsMode, onCancel]);

    const submit = async () => {
        if (!canSubmit || requestId === undefined) return;
        setSubmitting(true);
        try {
            await onSubmitVerifyCode(requestId, trimmed);
        } finally {
            setSubmitting(false);
        }
    };

    const submitCreds = () => {
        if (!canSubmitCreds) return;
        const payload: ChannelsBindCreds = {};
        for (const field of credentialFields) {
            const value = credValues[field.key]?.trim() ?? "";
            if (value || field.required) payload[field.key] = value;
        }
        setCredsSubmitted(true);
        onBindCreds(payload);
    };

    return (
        <Modal
            open={open}
            onClose={onCancel}
            title={t("channels.bindTitle")}
            className="channel-bind-modal"
            actions={
                credsMode || state === "awaiting_verify_code" ? (
                    <>
                        <Button variant="ghost" onClick={onCancel}>
                            {t("channels.cancel")}
                        </Button>
                        <Button
                            type="submit"
                            form={`${formId}-${credsMode ? "credentials" : "verify"}`}
                            variant="primary"
                            disabled={credsMode ? !canSubmitCreds : !canSubmit}
                        >
                            {t(credsMode ? "channels.connect" : "channels.submitCode")}
                        </Button>
                    </>
                ) : (
                    <Button onClick={onCancel}>{t("channels.close")}</Button>
                )
            }
            onOpenAutoFocus={(e) => {
                e.preventDefault();
                inputRef.current?.focus();
            }}
        >
            {error && (
                <Callout tone="warn" role="alert">
                    {error}
                </Callout>
            )}

            {state === "awaiting_scan" &&
                (channel?.qrUrl ? (
                    <div className="channel-bind-qr">
                        <QRCodeSVG
                            value={channel.qrUrl}
                            size={200}
                            level="M"
                            role="img"
                            aria-label={t("channels.scanHint")}
                        />
                        <p className="channel-bind-hint">{t("channels.scanHint")}</p>
                    </div>
                ) : (
                    <p className="channel-bind-hint">{t("channels.connectingHint")}</p>
                ))}

            {state === "scanned" && (
                <p className="channel-bind-hint">{t("channels.scannedHint")}</p>
            )}

            {credsMode && (
                <form
                    id={`${formId}-credentials`}
                    className="channel-bind-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        submitCreds();
                    }}
                >
                    {credsHint && <p className="channel-bind-hint">{credsHint}</p>}
                    {credentialFields.map((field, index) => {
                        const label = extensionConfigText(field.schema, locale, "title", field.key);
                        const placeholder = extensionConfigText(
                            field.schema,
                            locale,
                            "description",
                            label,
                        );
                        return (
                            <FormField key={field.key} label={label}>
                                <TextInput
                                    ref={index === 0 ? inputRef : undefined}
                                    type={field.secret ? "password" : "text"}
                                    value={credValues[field.key] ?? ""}
                                    placeholder={placeholder}
                                    onChange={(e) =>
                                        setCredValues((prev) => ({
                                            ...prev,
                                            [field.key]: e.target.value,
                                        }))
                                    }
                                />
                            </FormField>
                        );
                    })}
                </form>
            )}

            {state === "awaiting_verify_code" && (
                <form
                    id={`${formId}-verify`}
                    className="channel-bind-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void submit();
                    }}
                >
                    <p className="channel-bind-hint">
                        {channel?.retry
                            ? t("channels.verifyCodeRetry")
                            : t("channels.verifyCodeHint")}
                    </p>
                    <FormField label={t("channels.verifyCodePlaceholder")}>
                        <TextInput
                            ref={inputRef}
                            type="text"
                            value={code}
                            inputMode="numeric"
                            placeholder={t("channels.verifyCodePlaceholder")}
                            onChange={(e) => setCode(e.target.value)}
                        />
                    </FormField>
                </form>
            )}

            {/* `connecting` covers the gap between channels.bind resolving
                and the first awaiting_scan push carrying the QR payload;
                without this the dialog would render empty. `unbound` is
                the same gap when the push has not landed at all yet. */}
            {!error &&
                !credsMode &&
                (state === "connecting" || state === "unbound" || state === undefined) && (
                    <p className="channel-bind-hint">{t("channels.connectingHint")}</p>
                )}

            {state === "expired" && (
                <Callout tone="warn" role="status">
                    {t("channels.expiredHint")}
                </Callout>
            )}

            {state === "error" && (
                // The pane-level `error` above already announces; both stay visible.
                <Callout tone="warn" role={error ? undefined : "alert"}>
                    {channel?.message ?? t("channels.genericError")}
                </Callout>
            )}

            {state === "connected" && !credsMode && (
                <p className="channel-bind-hint">{t("channels.boundHint")}</p>
            )}
        </Modal>
    );
}
