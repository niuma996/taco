/**
 * ProviderCard — shared clickable card for model and decision providers.
 *
 * Keeps icon slot, provider title, status dot, and metadata line aligned on a
 * fixed CSS grid across Settings tabs.
 */
import type { ReactNode } from "react";
import { StatusDot } from "./StatusDot.tsx";

export interface ProviderCardProps {
    icon: ReactNode;
    name: string;
    configured: boolean;
    ariaLabel: string;
    meta: ReactNode;
    disabled?: boolean;
    onClick: () => void;
}

export function ProviderCard({
    icon,
    name,
    configured,
    ariaLabel,
    meta,
    disabled,
    onClick,
}: ProviderCardProps) {
    return (
        <button
            type="button"
            className="provider-card"
            disabled={disabled}
            aria-label={ariaLabel}
            onClick={onClick}
        >
            <span className="provider-card__icon">{icon}</span>
            <span className="provider-card__name">{name}</span>
            <StatusDot tone={configured ? "ok" : "muted"} className="provider-card__status" />
            <span className="provider-card__meta">{meta}</span>
        </button>
    );
}
