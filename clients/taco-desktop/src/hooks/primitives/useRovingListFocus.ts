import { type KeyboardEvent, type RefObject, useCallback, useEffect, useRef } from "react";

export interface UseRovingListFocusOptions<TItem extends HTMLElement = HTMLButtonElement> {
    selector: string;
    requireTargetMatch?: boolean;
    onFocusRow?: (row: TItem) => void;
}

/** Keyboard roving focus (ArrowUp / ArrowDown / Home / End) for list containers. */
export function useRovingListFocus<
    TContainer extends HTMLElement,
    TItem extends HTMLElement = HTMLButtonElement,
>(
    containerRef: RefObject<TContainer | null>,
    options: UseRovingListFocusOptions<TItem>,
): (event: KeyboardEvent<TContainer>) => void {
    const optionsRef = useRef(options);
    useEffect(() => {
        optionsRef.current = options;
    });

    return useCallback(
        (event: KeyboardEvent<TContainer>) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            const { selector, requireTargetMatch, onFocusRow } = optionsRef.current;
            if (
                requireTargetMatch &&
                (!(event.target instanceof HTMLElement) || !event.target.closest(selector))
            ) {
                return;
            }
            const rows = Array.from(containerRef.current?.querySelectorAll<TItem>(selector) ?? []);
            if (rows.length === 0) return;
            event.preventDefault();
            const current = rows.indexOf(document.activeElement as TItem);
            const index =
                event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? rows.length - 1
                      : Math.min(
                            rows.length - 1,
                            Math.max(
                                0,
                                (current < 0 ? -1 : current) + (event.key === "ArrowDown" ? 1 : -1),
                            ),
                        );
            const row = rows[index];
            if (!row) return;
            row.focus();
            onFocusRow?.(row);
        },
        [containerRef],
    );
}
