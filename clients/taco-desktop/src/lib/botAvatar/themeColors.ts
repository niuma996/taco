/**
 * Resolves `--avatar-*` CSS tokens from `document.documentElement` to `#rrggbb`
 * hex strings (required by `open-bot-avatar`'s `renderAvatarSvg` in `still`
 * mode) and observes `data-theme` switches to keep mounted avatars in sync.
 */

import type { AvatarColorId } from "./palette";

type ThemeListener = () => void;

const listeners = new Set<ThemeListener>();
let observer: MutationObserver | null = null;

function ensureObserver(): void {
    if (observer || typeof document === "undefined" || typeof MutationObserver === "undefined") {
        return;
    }
    observer = new MutationObserver(() => {
        for (const listener of listeners) {
            listener();
        }
    });
    observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
    });
}

export function subscribeAvatarThemeChange(listener: ThemeListener): () => void {
    listeners.add(listener);
    ensureObserver();
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && observer) {
            observer.disconnect();
            observer = null;
        }
    };
}

/** Normalize `#rgb`, `#rrggbb`, or `rgb(r, g, b)` to `#rrggbb`; returns undefined if unrecognized. */
export function cssColorToHex(raw: string): string | undefined {
    const trimmed = raw.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed);
    if (short) {
        return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
    }
    const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/.exec(trimmed);
    if (rgb) {
        const channels = [rgb[1], rgb[2], rgb[3]].map((n) =>
            Math.max(0, Math.min(255, Number.parseInt(n ?? "0", 10)))
                .toString(16)
                .padStart(2, "0"),
        );
        return `#${channels.join("")}`;
    }
    return undefined;
}

/** Resolve a CSS custom property on `:root` to `#rrggbb` hex, falling back to `var(...)` in headless tests. */
function resolveRootTokenHex(tokenName: string): string | undefined {
    if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
        return undefined;
    }
    const raw = getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim();
    if (!raw) return undefined;
    return cssColorToHex(raw);
}

export function resolveAvatarThemeColors(colorId: AvatarColorId): {
    readonly color: string;
    readonly eyeColor: string;
} {
    const bodyToken = `--avatar-palette-${colorId}`;
    return {
        color: resolveRootTokenHex(bodyToken) ?? `var(${bodyToken})`,
        eyeColor: resolveRootTokenHex("--avatar-eye") ?? "var(--avatar-eye)",
    };
}
