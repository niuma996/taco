/**
 * Modal — shared Radix Dialog shell: portal, scrim, centered content, title,
 * and a right-aligned actions row. Every dismiss path routes through
 * `onClose`; `dismissible={false}` ignores Escape/scrim while busy.
 * `description` is only for a real summary line — Radix links it via
 * aria-describedby.
 *
 * Layout contract: title, description and the `actions` row are pinned;
 * `children` sit in a scrolling `.ui-modal-body`. A dialog that renders its
 * own `.ui-modal-actions` inside children opts out of the pinned footer.
 * `bare` is for a surface that draws its own header — the title stays
 * (`.sr-only`) so the dialog keeps an accessible name.
 */
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { createContext, type ReactNode, useContext, useRef } from "react";

const ModalNestingContext = createContext(0);

type ModalSize = "sm" | "md" | "lg" | "config";

export interface ModalProps {
    open: boolean;
    onClose: () => void;
    /** When false, Escape and scrim clicks are ignored (busy states). */
    dismissible?: boolean;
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
        <Dialog.Root
            open={open}
            onOpenChange={(next) => {
                if (!next && dismissible) onClose();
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
                                    onClick={() => {
                                        if (dismissible) onClose();
                                    }}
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
                        {actions !== undefined && <div className="ui-modal-actions">{actions}</div>}
                    </ModalNestingContext.Provider>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
