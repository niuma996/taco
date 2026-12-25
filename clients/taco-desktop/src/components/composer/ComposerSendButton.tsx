import { ArrowUp, Square } from "lucide-react";

export interface ComposerSendButtonProps {
    mode: "send" | "stop";
    label: string;
    disabled?: boolean;
    onClick: () => void;
}

export function ComposerSendButton({ mode, label, disabled, onClick }: ComposerSendButtonProps) {
    return (
        <button
            type="button"
            className={`prompt-button send-toggle ${mode}`}
            aria-label={label}
            title={label}
            onClick={onClick}
            disabled={disabled}
        >
            {/* Keyed remount replays the swap animation on every state change. */}
            <span key={mode} className="send-toggle-icon">
                {mode === "stop" ? (
                    <Square size={16} fill="currentColor" aria-hidden="true" />
                ) : (
                    <ArrowUp size={16} aria-hidden="true" />
                )}
            </span>
        </button>
    );
}
