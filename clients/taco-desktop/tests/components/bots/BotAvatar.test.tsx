import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BotAvatar } from "../../../src/components/bots/BotAvatar";
import { BotGroupAvatar } from "../../../src/components/bots/BotGroupAvatar";

describe("BotAvatar", () => {
    it("renders uploaded raster data URLs as <img>", () => {
        const src = "data:image/png;base64,iVBORw0KGgo=";
        const { container } = render(<BotAvatar bot={{ name: "Alice", avatar: src }} size="md" />);
        const img = container.querySelector("img");
        expect(img).not.toBeNull();
        expect(img?.getAttribute("src")).toBe(src);
    });

    it("renders morph:<shape>:<color> as procedural avatar, still when idle and live when thinking", () => {
        const { container, rerender } = render(
            <BotAvatar bot={{ name: "Helper", avatar: "morph:hexagon:amber", isMaster: true }} />,
        );
        const wrapper = container.querySelector(".bot-avatar");
        expect(wrapper?.classList.contains("bot-avatar--animated")).toBe(true);
        const host = container.querySelector(".bot-avatar-animated-host");
        expect(host?.getAttribute("data-avatar-shape")).toBe("hexagon");
        expect(host?.getAttribute("data-avatar-color")).toBe("amber");
        expect(host?.getAttribute("data-avatar-state")).toBe("idle");
        expect(host?.getAttribute("data-avatar-still")).toBe("true");

        rerender(
            <BotAvatar
                bot={{ name: "Helper", avatar: "morph:hexagon:amber", isMaster: true }}
                liveState="thinking"
            />,
        );
        expect(host?.getAttribute("data-avatar-state")).toBe("thinking");
        expect(host?.getAttribute("data-avatar-still")).toBe("false");
    });

    it("plays a library expression when an idle procedural face's row is hovered", () => {
        const { container } = render(
            <div className="bots-sidebar__item">
                <BotAvatar bot={{ name: "Helper", avatar: "morph:hexagon:amber" }} />
            </div>,
        );
        const row = container.querySelector(".bots-sidebar__item");
        act(() => {
            row?.dispatchEvent(new Event("pointerenter"));
        });
        const host = container.querySelector(".bot-avatar-animated-host");
        expect(host?.getAttribute("data-avatar-still")).toBe("false");
        expect(host?.getAttribute("data-avatar-notice")).toMatch(/^(hop|glance|wink|bob)$/);
    });

    it("does not play a hover expression while the procedural face is already live", () => {
        const { container } = render(
            <div className="bots-sidebar__item">
                <BotAvatar
                    bot={{ name: "Helper", avatar: "morph:hexagon:amber" }}
                    liveState="thinking"
                />
            </div>,
        );
        act(() => {
            container
                .querySelector(".bots-sidebar__item")
                ?.dispatchEvent(new Event("pointerenter"));
        });
        const host = container.querySelector(".bot-avatar-animated-host");
        expect(host?.getAttribute("data-avatar-state")).toBe("thinking");
        expect(host?.getAttribute("data-avatar-notice")).toBeNull();
    });

    it("renders a stored short name as the initial badge without Lucide SVGs", () => {
        const { container } = render(
            <BotAvatar bot={{ name: "Master", avatar: "crown", isMaster: true }} size="sm" />,
        );
        expect(container.querySelector("svg")).toBeNull();
        expect(container.textContent).toBe("M");
    });

    it("renders a stored short string as the display-name initial", () => {
        const { container } = render(<BotAvatar bot={{ name: "Fox", avatar: "🦊" }} size="sm" />);
        expect(container.textContent).toBe("F");
    });
});

describe("BotGroupAvatar", () => {
    const makeBot = (n: number) => ({
        id: `bot-${n}`,
        name: `Bot ${n}`,
        avatar: "morph:orb:ink",
    });

    it("uses two-column side-by-side layout for 2 bots and pyramid layout for 3 bots", () => {
        const { container: two } = render(
            <BotGroupAvatar members={[makeBot(1), makeBot(2)]} size="md" />,
        );
        expect(two.querySelector(".bot-group-avatar")?.getAttribute("data-group-layout")).toBe(
            "two",
        );
        expect(two.querySelectorAll(".bot-group-avatar__cell").length).toBe(2);

        const { container: three } = render(
            <BotGroupAvatar members={[makeBot(1), makeBot(2), makeBot(3)]} size="md" />,
        );
        expect(three.querySelector(".bot-group-avatar")?.getAttribute("data-group-layout")).toBe(
            "three",
        );
        expect(three.querySelectorAll(".bot-group-avatar__cell").length).toBe(3);
    });

    it("renders first 3 bots plus +N overflow badge in 2x2 grid for 4+ bots", () => {
        const { container: four } = render(
            <BotGroupAvatar members={[makeBot(1), makeBot(2), makeBot(3), makeBot(4)]} size="md" />,
        );
        expect(four.querySelector(".bot-group-avatar")?.getAttribute("data-group-layout")).toBe(
            "four",
        );
        expect(four.querySelectorAll(".bot-avatar").length).toBe(3);
        expect(four.querySelector(".bot-group-avatar__overflow")?.textContent).toBe("+1");

        const { container: five } = render(
            <BotGroupAvatar
                members={[makeBot(1), makeBot(2), makeBot(3), makeBot(4), makeBot(5)]}
                size="md"
            />,
        );
        expect(five.querySelectorAll(".bot-avatar").length).toBe(3);
        expect(five.querySelector(".bot-group-avatar__overflow")?.textContent).toBe("+2");
    });
});
