/**
 * EmptyChatState — centered dome emblem + calm entrance slogan shown in <main>
 * when the active chat has no messages yet.
 *
 * Motion is intentionally finite: each new empty chat picks a fresh slogan,
 * types it out once with a subtle trailing caret that fades away on settle,
 * and then stays completely still so it never pulls focus while the user
 * thinks or composes a prompt. Clicking the slogan gently fades to the next
 * line on demand.
 */

import { useEffect, useRef, useState } from "react";
import tacoEmptyLogo from "../assets/empty-chat-logos/taco-dome-gray.svg";
import { useT, useUiLanguage } from "../i18n/useI18n";

const START_DELAY_MS = 120;
const TYPE_MS = 38;
const EXIT_MS = 180;
const FALLBACK_SLOGAN = "Type a prompt and start a new chat.";

type Phase = "typing" | "settled" | "exiting";

// Remember the last shown index across mounts so opening consecutive new chats
// surfaces a different line without needing persistent state.
let lastPickedIndex = -1;

function pickInitialIndex(length: number): number {
    if (length <= 1) {
        lastPickedIndex = 0;
        return 0;
    }
    let next = Math.floor(Math.random() * length);
    if (next === lastPickedIndex) {
        next = (next + 1) % length;
    }
    lastPickedIndex = next;
    return next;
}

function prefersReducedMotion(): boolean {
    return (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
}

export function EmptyChatState() {
    const { t } = useT();
    const lang = useUiLanguage();
    // returnObjects: true returns the array as-is when the key holds a
    // JSON array. Both locale files declare `session.slogans` as an array
    // of plain strings, but TypeScript types it as unknown — coerce with
    // an Array.isArray guard so a future shape change degrades to the
    // fallback text instead of crashing.
    const raw = t("session.slogans", { returnObjects: true }) as unknown;
    const slogans: string[] = Array.isArray(raw)
        ? raw.filter((s): s is string => typeof s === "string")
        : [];
    const pool = slogans.length > 0 ? slogans : [FALLBACK_SLOGAN];
    const reducedMotion = prefersReducedMotion();

    const [index, setIndex] = useState(() => pickInitialIndex(pool.length));
    const slogan = pool[index % pool.length] ?? FALLBACK_SLOGAN;
    const [phase, setPhase] = useState<Phase>(() => (reducedMotion ? "settled" : "typing"));
    const [typed, setTyped] = useState(() => (reducedMotion ? slogan.length : 0));

    // Re-type in the new language when the user switches UI locale mid-session.
    const prevLangRef = useRef(lang);
    useEffect(() => {
        if (prevLangRef.current === lang) return;
        prevLangRef.current = lang;
        const nextSlogan = pool[index % pool.length] ?? FALLBACK_SLOGAN;
        if (prefersReducedMotion()) {
            setTyped(nextSlogan.length);
            setPhase("settled");
            return;
        }
        setTyped(0);
        setPhase("typing");
    }, [lang, index, pool]);

    // Drive finite typing and click-triggered exit transitions; once settled,
    // no timers remain active.
    useEffect(() => {
        if (phase === "typing") {
            if (typed >= slogan.length) {
                setPhase("settled");
                return;
            }
            const delay = typed === 0 ? START_DELAY_MS : TYPE_MS;
            const id = window.setTimeout(() => setTyped((n) => n + 1), delay);
            return () => window.clearTimeout(id);
        }
        if (phase === "exiting") {
            const id = window.setTimeout(() => {
                const nextIndex = (index + 1) % pool.length;
                lastPickedIndex = nextIndex;
                setIndex(nextIndex);
                setTyped(0);
                setPhase("typing");
            }, EXIT_MS);
            return () => window.clearTimeout(id);
        }
    }, [phase, typed, slogan.length, index, pool.length]);

    const canCycle = pool.length > 1;
    const handleCycle = () => {
        if (!canCycle || phase === "exiting") return;
        if (prefersReducedMotion()) {
            const nextIndex = (index + 1) % pool.length;
            const nextSlogan = pool[nextIndex] ?? FALLBACK_SLOGAN;
            lastPickedIndex = nextIndex;
            setIndex(nextIndex);
            setTyped(nextSlogan.length);
            setPhase("settled");
            return;
        }
        setPhase("exiting");
    };

    const visibleText = reducedMotion ? slogan : slogan.slice(0, typed);
    const sloganClass = `empty-chat-state__slogan${
        phase === "exiting" ? " empty-chat-state__slogan--exiting" : ""
    }`;
    const caret = !reducedMotion && (
        <span
            className={`empty-chat-state__caret${
                phase === "settled" ? " empty-chat-state__caret--settle" : ""
            }`}
            aria-hidden="true"
        />
    );

    return (
        <div className="empty-chat-state">
            <img src={tacoEmptyLogo} alt="" className="empty-chat-state__logo" />
            {canCycle ? (
                <button
                    type="button"
                    className={`${sloganClass} empty-chat-state__slogan--interactive`}
                    onClick={handleCycle}
                    aria-label={slogan}
                >
                    <span aria-hidden="true">{visibleText}</span>
                    {caret}
                </button>
            ) : (
                <p className={sloganClass} aria-label={slogan}>
                    <span aria-hidden="true">{visibleText}</span>
                    {caret}
                </p>
            )}
        </div>
    );
}
