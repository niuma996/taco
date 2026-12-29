/**
 * Modal — shared Radix Dialog shell (portal, scrim, centered content, title, right-aligned actions); all dismiss paths via onClose (dismissible={false} blocks Escape/scrim while busy).
 * Layout: title, optional description (Radix aria-describedby) and actions pinned; children in scrolling .ui-modal-body (rendering own .ui-modal-actions inside children opts out).
 * bare draws own header; title stays .sr-only for accessible name.
 */
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Button } from "./Button.tsx";

const ModalNestingContext = createContext(0);

type ModalSize = "sm" | "md" | "lg" | "config";

interface ModalDirtyConfirmLabels {
    readonly title?: string;
    readonly message?: string;
    readonly confirmLabel?: string;
    readonly cancelLabel?: string;
}

export interface ModalProps {
    open: boolean;
    onClose: () => void;
    /** When false, Escape and scrim clicks are ignored (busy states). */
    dismissible?: boolean;
    /** When true, Escape, scrim click, and header close prompt before discarding. */
    dirty?: boolean;
    /** Optional localized copy for the unsaved-changes discard confirmation dialog. */
    dirtyConfirm?: ModalDirtyConfirmLabels;
    title: ReactNode;
    /** Secondary line under the title, linked as the dialog's description. */
    description?: ReactNode;
    /** Preset width/height tier matching DESIGN.md. */
    size?: ModalSize;
    /** Stacking tier: "nested" sits above a config modal (sub-modals). */
    layer?: "default" | "nested";
    /** Show a circular close button in the default header row. */
    showClose?: boolean;
    closeLabel?: string;
    /** Appended to "ui-modal" — feature modifier classes (e.g. "mcp-server-modal"). */
    className?: string;
    /** Appended to "ui-modal-backdrop" — feature scrims (e.g. a blur). */
    backdropClassName?: string;
    /** Render children on the bare surface: no visible title, no scroll body. */
    bare?: boolean;
    /** Remove default scroll-body padding/negative margin for flush layouts. */
    noBodyPadding?: boolean;
    /** Radix open-autofocus hook, for dialogs that focus a specific control. */
    onOpenAutoFocus?: (event: Event) => void;
    /** Resolves the element that takes focus when the dialog closes. Defaults to
     *  whatever was focused when it opened — but a dialog opened from a dropdown
     *  item captures an element that unmounts with the menu, so callers that know
     *  a stable target pass a resolver here. Resolved at close time, because the
     *  target may remount while the dialog is open. */
    restoreFocusTo?: () => Element | null;
    /** Right-aligned button row; omit when children render their own actions. */
    actions?: ReactNode;
    children?: ReactNode;
}

export function Modal(props: ModalProps) {
    const {
        open,
        onClose,
        dismissible = true,
        dirty = false,
        dirtyConfirm,
        title,
        description,
        size,
        layer = "default",
        showClose = false,
        closeLabel = "Close",
        className,
        backdropClassName,
        bare = false,
        noBodyPadding = false,
        onOpenAutoFocus,
        restoreFocusTo,
        actions,
        children,
    } = props;
    const [confirmingDiscard, setConfirmingDiscard] = useState(false);
    const stayButtonRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (!open || !dirty) setConfirmingDiscard(false);
    }, [open, dirty]);

    const requestClose = () => {
        if (!dismissible) return;
        if (dirty) {
            setConfirmingDiscard(true);
            return;
        }
        onClose();
    };

    // Radix restores focus only to a Dialog.Trigger, and our modals are
    // controlled without one (close would otherwise dump focus on <body>).
    // Capture the pre-open element at open-autofocus time — before Radix
    // moves focus into the dialog — and restore it on close.
    const depth = useContext(ModalNestingContext);
    const isNested = layer === "nested" || depth > 0;
    const restoreFocusToRef = useRef<Element | null>(null);
    const overlayClasses = [
        "ui-modal-backdrop",
        isNested && "ui-modal-backdrop--nested",
        backdropClassName,
    ]
        .filter(Boolean)
        .join(" ");
    const modalClasses = [
        "ui-modal",
        size && `ui-modal--${size}`,
        isNested && "ui-modal--nested",
        className,
    ]
        .filter(Boolean)
        .join(" ");
    return (
        <>
            <Dialog.Root
                open={open}
                onOpenChange={(next) => {
                    if (!next && !confirmingDiscard) requestClose();
                }}
            >
                <Dialog.Portal>
                    <Dialog.Overlay className={overlayClasses} />
                    <Dialog.Content
                        className={modalClasses}
                        data-modal-layer={isNested ? "nested" : "default"}
                        onOpenAutoFocus={(e) => {
                            restoreFocusToRef.current = document.activeElement;
                            onOpenAutoFocus?.(e);
                        }}
                        onCloseAutoFocus={(e) => {
                            e.preventDefault();
                            const preferred = restoreFocusTo?.();
                            const target = preferred?.isConnected
                                ? preferred
                                : restoreFocusToRef.current;
                            if (target?.isConnected) (target as HTMLElement).focus();
                        }}
                    >
                        {/* `bare` dialogs draw their own header, but Radix still needs
                            a Title to label the dialog — hide it rather than drop it. */}
                        <ModalNestingContext.Provider value={depth + 1}>
                            {bare ? (
                                <Dialog.Title className="sr-only">{title}</Dialog.Title>
                            ) : showClose ? (
                                <div className="ui-modal-header">
                                    <Dialog.Title className="ui-modal-title">{title}</Dialog.Title>
                                    <button
                                        type="button"
                                        className="ui-modal-close"
                                        aria-label={closeLabel}
                                        disabled={!dismissible}
                                        onClick={requestClose}
                                    >
                                        <X size={16} aria-hidden="true" />
                                    </button>
                                </div>
                            ) : (
                                <Dialog.Title className="ui-modal-title">{title}</Dialog.Title>
                            )}
                            {!bare && description !== undefined && (
                                <Dialog.Description className="ui-modal-message">
                                    {description}
                                </Dialog.Description>
                            )}
                            {bare ? (
                                children
                            ) : (
                                <div
                                    className={`ui-modal-body${noBodyPadding ? " ui-modal-body--flush" : ""}`}
                                >
                                    {children}
                                </div>
                            )}
                            {actions !== undefined && (
                                <div className="ui-modal-actions">{actions}</div>
                            )}
                        </ModalNestingContext.Provider>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
            {dirty && (
                <Modal
                    open={confirmingDiscard}
                    onClose={() => setConfirmingDiscard(false)}
                    layer="nested"
                    title={dirtyConfirm?.title ?? "Discard unsaved changes?"}
                    description={
                        dirtyConfirm?.message ??
                        "Your edits have not been saved yet. Closing now will discard them."
                    }
                    onOpenAutoFocus={(e) => {
                        e.preventDefault();
                        stayButtonRef.current?.focus();
                    }}
                    actions={
                        <>
                            <Button
                                ref={stayButtonRef}
                                variant="ghost"
                                onClick={() => setConfirmingDiscard(false)}
                            >
                                {dirtyConfirm?.cancelLabel ?? "Keep editing"}
                            </Button>
                            <Button
                                variant="danger"
                                onClick={() => {
                                    setConfirmingDiscard(false);
                                    onClose();
                                }}
                            >
                                {dirtyConfirm?.confirmLabel ?? "Discard changes"}
                            </Button>
                        </>
                    }
                />
            )}
        </>
    );
}
