import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useGlobalShortcuts } from "../../src/hooks/useGlobalShortcuts";

afterEach(cleanup);

function Harness(props: {
    onNewSession?: () => void;
    onToggleSidebar?: () => void;
    onFocusSearch?: () => void;
    onJumpNextBlocked?: () => void;
    canAbort?: () => boolean;
    onEscHint?: () => void;
    onAbort?: () => void;
    withDialog?: boolean;
    withMenu?: boolean;
}) {
    useGlobalShortcuts({
        onNewSession: props.onNewSession ?? (() => {}),
        onToggleSidebar: props.onToggleSidebar ?? (() => {}),
        onFocusSearch: props.onFocusSearch ?? (() => {}),
        onJumpNextBlocked: props.onJumpNextBlocked,
        canAbort: props.canAbort ?? (() => false),
        onEscHint: props.onEscHint ?? (() => {}),
        onAbort: props.onAbort ?? (() => {}),
    });
    return (
        <div>
            <input aria-label="input" />
            <textarea aria-label="textarea" />
            {props.withDialog && <div role="dialog" />}
            {props.withMenu && <div role="menu" />}
        </div>
    );
}

describe("useGlobalShortcuts", () => {
    it("dispatches Cmd/Ctrl+N, B, and K shortcuts", () => {
        const onNewSession = vi.fn();
        const onToggleSidebar = vi.fn();
        const onFocusSearch = vi.fn();
        render(
            <Harness
                onNewSession={onNewSession}
                onToggleSidebar={onToggleSidebar}
                onFocusSearch={onFocusSearch}
            />,
        );

        fireEvent.keyDown(window, { key: "n", metaKey: true });
        fireEvent.keyDown(window, { key: "b", ctrlKey: true });
        fireEvent.keyDown(window, { key: "K", metaKey: true });

        expect(onNewSession).toHaveBeenCalledTimes(1);
        expect(onToggleSidebar).toHaveBeenCalledTimes(1);
        expect(onFocusSearch).toHaveBeenCalledTimes(1);
    });

    it("suppresses shortcuts during IME composition or when a dialog is open", () => {
        const onNewSession = vi.fn();
        const onAbort = vi.fn();
        const view = render(
            <Harness onNewSession={onNewSession} canAbort={() => true} onAbort={onAbort} />,
        );

        fireEvent.keyDown(window, { key: "n", metaKey: true, isComposing: true });
        fireEvent.keyDown(window, { key: "n", metaKey: true, keyCode: 229 });
        expect(onNewSession).not.toHaveBeenCalled();

        view.rerender(
            <Harness
                onNewSession={onNewSession}
                canAbort={() => true}
                onAbort={onAbort}
                withDialog
            />,
        );
        fireEvent.keyDown(window, { key: "n", metaKey: true });
        fireEvent.keyDown(window, { key: "Escape" });
        fireEvent.keyDown(window, { key: "Escape" });
        expect(onNewSession).not.toHaveBeenCalled();
        expect(onAbort).not.toHaveBeenCalled();
    });

    it("aborts on double-Escape within 500ms, shows hint on first, and allows textarea", () => {
        vi.useFakeTimers();
        try {
            const onEscHint = vi.fn();
            const onAbort = vi.fn();
            const { getByLabelText } = render(
                <Harness canAbort={() => true} onEscHint={onEscHint} onAbort={onAbort} />,
            );

            const textarea = getByLabelText("textarea");
            fireEvent.keyDown(textarea, { key: "Escape" });
            expect(onEscHint).toHaveBeenCalledTimes(1);
            expect(onAbort).not.toHaveBeenCalled();

            vi.advanceTimersByTime(300);
            fireEvent.keyDown(textarea, { key: "Escape" });
            expect(onAbort).toHaveBeenCalledTimes(1);

            // Expired window only triggers hint again.
            fireEvent.keyDown(window, { key: "Escape" });
            vi.advanceTimersByTime(600);
            fireEvent.keyDown(window, { key: "Escape" });
            expect(onEscHint).toHaveBeenCalledTimes(3);
            expect(onAbort).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("suppresses double-Escape on text inputs and while menus are open", () => {
        const onEscHint = vi.fn();
        const onAbort = vi.fn();
        const view = render(
            <Harness canAbort={() => true} onEscHint={onEscHint} onAbort={onAbort} />,
        );

        const input = view.getByLabelText("input");
        fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.keyDown(input, { key: "Escape" });
        expect(onEscHint).not.toHaveBeenCalled();
        expect(onAbort).not.toHaveBeenCalled();

        view.rerender(
            <Harness canAbort={() => true} onEscHint={onEscHint} onAbort={onAbort} withMenu />,
        );
        fireEvent.keyDown(window, { key: "Escape" });
        fireEvent.keyDown(window, { key: "Escape" });
        expect(onEscHint).not.toHaveBeenCalled();
        expect(onAbort).not.toHaveBeenCalled();
    });

    it("dispatches Cmd/Ctrl+Shift+J to onJumpNextBlocked and ignores plain Cmd/Ctrl+J or dialogs", () => {
        const onJumpNextBlocked = vi.fn();
        const view = render(<Harness onJumpNextBlocked={onJumpNextBlocked} />);

        fireEvent.keyDown(window, { key: "j", metaKey: true });
        expect(onJumpNextBlocked).not.toHaveBeenCalled();

        fireEvent.keyDown(window, { key: "j", metaKey: true, shiftKey: true });
        fireEvent.keyDown(window, { key: "J", ctrlKey: true, shiftKey: true });
        fireEvent.keyDown(window, { key: "J", metaKey: true, shiftKey: true, repeat: true });
        expect(onJumpNextBlocked).toHaveBeenCalledTimes(2);

        fireEvent.keyDown(window, { key: "J", metaKey: true, shiftKey: true, isComposing: true });
        view.rerender(<Harness onJumpNextBlocked={onJumpNextBlocked} withDialog />);
        fireEvent.keyDown(window, { key: "J", metaKey: true, shiftKey: true });
        expect(onJumpNextBlocked).toHaveBeenCalledTimes(2);
    });
});
