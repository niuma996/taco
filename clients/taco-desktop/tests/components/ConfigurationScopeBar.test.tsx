import { strict as assert } from "node:assert";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { ConfigurationScopeBar } from "../../src/components/ConfigurationScopeBar";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({ t: (key: string) => key, i18n: { language: "en" } })),
}));
afterEach(cleanup);
const targets = [{ value: "/repo", label: "repo", detail: "/repo", kind: "workspace" as const }];

describe("ConfigurationScopeBar", () => {
    it("keeps the target picker above source tabs, including when viewing global definitions", () => {
        const onScopeChange = vi.fn();
        const view = render(
            <ConfigurationScopeBar
                variant="catalog"
                scope="effective"
                onScopeChange={onScopeChange}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
            />,
        );
        // effective, builtin, global, workspace, associated, compat
        assert.equal(screen.getAllByRole("tab").length, 6);
        assert.equal(
            screen
                .getByRole("tab", { name: /configScope.effective/ })
                .getAttribute("aria-selected"),
            "true",
        );
        assert.ok(screen.getByRole("tab", { name: /configScope.builtin/ }));
        assert.ok(screen.getByRole("tab", { name: /configScope.associated/ }));
        assert.equal(screen.queryByRole("tab", { name: /configScope.channel/ }), null);
        const picker = screen.getByRole("combobox", { name: "configScope.targetLabel" });
        assert.ok(
            picker.compareDocumentPosition(screen.getByRole("tablist")) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        );
        // Built-in definitions sit right after the effective view, ahead of the
        // global layer.
        const order = screen.getAllByRole("tab").map((tab) => tab.textContent);
        assert.deepEqual(order, [
            "configScope.effective",
            "configScope.builtin",
            "configScope.global",
            "configScope.workspace",
            "configScope.associated",
            "configScope.compat",
        ]);
        fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });
        assert.deepEqual(onScopeChange.mock.calls.at(-1), ["builtin"]);
        view.rerender(
            <ConfigurationScopeBar
                variant="catalog"
                scope="global"
                onScopeChange={onScopeChange}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
            />,
        );
        assert.ok(screen.getByRole("combobox", { name: "configScope.targetLabel" }));
        assert.ok(screen.getByText("~/.taco"));
    });

    it("shows the compatibility directory as its own tab", () => {
        render(
            <ConfigurationScopeBar
                variant="catalog"
                scope="effective"
                onScopeChange={() => {}}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
                layerCounts={{ effective: 70, global: 16, compat: 44 }}
            />,
        );
        const compat = screen.getByRole("tab", { name: /configScope.compat/ });
        assert.ok(within(compat).getByText("44"));
    });

    it("passes layer counts and disabled hints into the real source tabs", () => {
        const onScopeChange = vi.fn();
        render(
            <ConfigurationScopeBar
                variant="catalog"
                scope="effective"
                onScopeChange={onScopeChange}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
                layerCounts={{ effective: 4, associated: 0 }}
                disabledLayerHints={{ associated: "Grant a directory first" }}
            />,
        );
        assert.ok(
            within(screen.getByRole("tab", { name: /configScope.effective/ })).getByText("4"),
        );
        const associated = screen.getByRole("tab", { name: /configScope.associated/ });
        assert.ok(within(associated).getByText("0"));
        assert.equal(associated.getAttribute("aria-disabled"), "true");
        assert.equal(associated.getAttribute("aria-description"), "Grant a directory first");
        fireEvent.click(associated);
        assert.equal(onScopeChange.mock.calls.length, 0);
    });

    it("keeps End on an activatable layer when the trailing layer is disabled", () => {
        const onScopeChange = vi.fn();
        render(
            <ConfigurationScopeBar
                variant="catalog"
                scope="effective"
                onScopeChange={onScopeChange}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
                disabledLayerHints={{
                    associated: "Grant a directory first",
                    compat: "No compatibility imports",
                }}
            />,
        );
        const tablist = screen.getByRole("tablist");
        // The trailing layers are disabled here, so End has to land on the
        // workspace layer instead of becoming a dead key.
        fireEvent.keyDown(tablist, { key: "End" });
        assert.deepEqual(onScopeChange.mock.calls.at(-1), ["workspace"]);
        assert.equal(
            document.activeElement?.textContent,
            "configScope.workspace",
            "focus lands on the activatable workspace layer",
        );
    });

    it("shows only the effective source for runtime tools and handles an absent target", () => {
        const view = render(
            <ConfigurationScopeBar
                variant="runtime"
                scope="effective"
                onScopeChange={() => {}}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
            />,
        );
        assert.equal(screen.getAllByRole("tab").length, 1);
        assert.ok(screen.getByRole("combobox"));
        view.rerender(
            <ConfigurationScopeBar
                variant="catalog"
                scope="effective"
                onScopeChange={() => {}}
                targetCwd={undefined}
                targetOptions={[]}
                onTargetChange={() => {}}
            />,
        );
        assert.ok(screen.getByText("configScope.noTarget"));
        assert.equal(screen.queryByRole("combobox"), null);
    });

    it("can render only the shared target picker for memory layers", () => {
        render(
            <ConfigurationScopeBar
                variant="target"
                mode="im"
                scope="effective"
                onScopeChange={() => {}}
                targetCwd="im://wechat/peer/chat"
                targetOptions={[
                    {
                        value: "im://wechat/peer/chat",
                        label: "Project chat",
                        detail: "im://wechat/peer/chat",
                        kind: "channel",
                        channelId: "wechat",
                    },
                ]}
                onTargetChange={() => {}}
            />,
        );
        assert.ok(screen.getByRole("combobox", { name: "configScope.targetLabel" }));
        assert.equal(screen.queryByRole("tablist"), null);
    });

    it("leaves the target picker without a leading icon", () => {
        const { container } = render(
            <ConfigurationScopeBar
                variant="catalog"
                mode="im"
                scope="effective"
                onScopeChange={() => {}}
                targetCwd="/repo"
                targetOptions={targets}
                onTargetChange={() => {}}
            />,
        );
        // The picker names its target in words and the badge says what kind it
        // is, so an icon in front of it only repeats that.
        assert.equal(container.querySelector(".configuration-scope-context > svg"), null);
    });

    it("distinguishes a loading IM list, a failed load and an empty result", () => {
        const retry = vi.fn();
        const input = {
            variant: "catalog" as const,
            scope: "effective" as const,
            mode: "im" as const,
            onScopeChange: () => {},
            targetCwd: undefined,
            targetOptions: [],
            onTargetChange: () => {},
            onRetryTargets: retry,
        };
        const view = render(<ConfigurationScopeBar {...input} targetsLoading />);
        assert.ok(screen.getByText("conversationNav.loading"));
        view.rerender(<ConfigurationScopeBar {...input} targetsError="offline" />);
        fireEvent.click(screen.getByRole("button", { name: "conversationNav.retry" }));
        assert.equal(retry.mock.calls.length, 1);
        view.rerender(<ConfigurationScopeBar {...input} />);
        assert.ok(screen.getByText("configScope.noChannel"));
    });
});
