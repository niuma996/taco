import { strict as assert } from "node:assert";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { SkillsPane, type SkillsPaneProps } from "../../src/views/SkillsPane";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({ t: (key: string) => key, i18n: { language: "en" } })),
}));

afterEach(cleanup);

const props: SkillsPaneProps = {
    skills: [
        {
            name: "review",
            description: "Review changes carefully",
            layer: { layer: "builtin" },
            filePath: "/skills/review/SKILL.md",
        },
        {
            name: "release",
            description: "Prepare a release",
            filePath: "/skills/release/SKILL.md",
        },
    ],
    totalCount: 2,
    skillsError: null,
    query: "",
    onQueryChange: () => {},
    diagnostics: [],
    selectedName: "review",
    onSelect: () => {},
    content:
        "---\nname: review\ndescription: metadata only\n---\n# Instructions\n\nKeep this **body** intact.",
    frontmatter: { name: "review", description: "metadata only" },
    body: "# Instructions\n\nKeep this **body** intact.",
    contentLoading: false,
    contentError: null,
};

describe("SkillsPane", () => {
    it("previews descriptions on selectable cards and preserves the Markdown detail", () => {
        const onSelect = vi.fn();
        render(<SkillsPane {...props} onSelect={onSelect} />);
        const card = screen.getByRole("button", { name: /review Review changes carefully/ });
        assert.ok(within(card).getByText("activity.skillsSourceBuiltin"));
        assert.equal(card.getAttribute("aria-current"), "true");
        fireEvent.click(screen.getByRole("button", { name: /release Prepare a release/ }));
        assert.deepEqual(onSelect.mock.calls, [["release", "unlayered:/skills/release/SKILL.md"]]);
        assert.ok(screen.getByRole("heading", { name: "Instructions", level: 1 }));
        assert.ok(screen.getByText("body", { selector: "strong" }));
        assert.equal(screen.queryByText(/metadata only/), null);
        assert.ok(screen.getByText("/skills/review/SKILL.md"));
    });

    it("keeps problems and same-name overrides separate from skill selection", () => {
        render(
            <SkillsPane
                {...props}
                diagnostics={[
                    { code: "parse_failed", path: "/broken/SKILL.md", message: "Invalid metadata" },
                    {
                        code: "duplicate_name",
                        path: "/shadowed/SKILL.md",
                        message: "Overridden skill",
                    },
                ]}
            />,
        );
        assert.equal(screen.getAllByRole("status").length, 2);
        assert.ok(screen.getByText("Invalid metadata"));
        assert.ok(screen.getByText("activity.skillsDiagnosticsOverrideTitle"));
        assert.equal(screen.queryByText("Overridden skill"), null);
        assert.ok(screen.getByRole("button", { name: /release/ }));
    });

    it("uses the existing controlled search and distinguishes no results from no skills", () => {
        const onQueryChange = vi.fn();
        const view = render(<SkillsPane {...props} onQueryChange={onQueryChange} />);
        fireEvent.click(screen.getByRole("button", { name: "pane.searchLabel" }));
        fireEvent.change(screen.getByRole("textbox", { name: "pane.searchLabel" }), {
            target: { value: "missing" },
        });
        assert.deepEqual(onQueryChange.mock.calls, [["missing"]]);
        view.rerender(<SkillsPane {...props} skills={[]} query="missing" />);
        assert.ok(screen.getByText("activity.skillsNoMatch"));
        assert.equal(screen.queryByText("activity.skillsEmptyState"), null);
        view.rerender(<SkillsPane {...props} skills={[]} query="" />);
        assert.ok(screen.getByText(/activity.skillsEmptyState/));
    });

    it("preserves loading, error, and model visibility states", () => {
        const view = render(
            <SkillsPane
                {...props}
                skills={props.skills.map((skill) => ({ ...skill, disableModelInvocation: true }))}
                contentLoading
            />,
        );
        assert.ok(screen.getByText("activity.contentNotEditable"));
        assert.ok(screen.getByText("activity.loading"));
        view.rerender(<SkillsPane {...props} contentError="Could not read skill" />);
        assert.equal(screen.getByRole("alert").textContent, "Could not read skill");
        assert.equal(screen.queryByRole("heading", { name: "Instructions" }), null);
    });

    it("labels a compatibility import instead of a configuration layer", () => {
        render(
            <SkillsPane
                {...props}
                skills={[
                    {
                        name: "compat",
                        description: "Imported from a compatibility directory",
                        filePath: "/home/user/.claude/skills/compat/SKILL.md",
                    },
                ]}
                selectedName="compat"
            />,
        );
        const card = screen.getByRole("button", { name: /compat/ });
        assert.ok(within(card).getByText("configScope.compat"));
        assert.equal(within(card).queryByText("configScope.global"), null);
    });

    it("surfaces shadowed badge and hint when a higher layer overrides a scoped skill", () => {
        render(
            <SkillsPane
                {...props}
                skills={[
                    {
                        name: "review",
                        description: "Global review",
                        layer: { layer: "global" },
                        filePath: "/global/skills/review/SKILL.md",
                        shadowed: true,
                        shadowedBy: {
                            layer: "workspace",
                            filePath: "/workspace/.taco/skills/review/SKILL.md",
                        },
                    },
                ]}
            />,
        );
        const badges = screen.getAllByText("configModal.shadowedBadge");
        assert.ok(badges.length >= 1);
        assert.equal(badges[0]?.getAttribute("title"), "configModal.shadowedByHint");
        assert.ok(document.querySelector(".skills-detail .ui-detail-kv"));
        assert.ok(screen.getByText("/workspace/.taco/skills/review/SKILL.md"));
    });

    it("keeps same-name winner and loser selection, detail, edit, and delete identities separate", async () => {
        const onSelect = vi.fn();
        const onSave = vi.fn(async (..._args: unknown[]) => {});
        const onDelete = vi.fn(async () => {});
        render(
            <SkillsPane
                {...props}
                skills={[
                    {
                        name: "review",
                        description: "workspace winner",
                        layer: { layer: "workspace" },
                        filePath: "/repo/.taco/skills/review/SKILL.md",
                        editable: true,
                    },
                    {
                        name: "review",
                        description: "global loser",
                        layer: { layer: "global" },
                        filePath: "/global/.taco/skills/review/SKILL.md",
                        editable: true,
                        shadowed: true,
                        shadowedBy: {
                            layer: "workspace",
                            filePath: "/repo/.taco/skills/review/SKILL.md",
                        },
                    },
                ]}
                selectedName="review"
                selectedSkillKey="global:/global/.taco/skills/review/SKILL.md"
                onSelect={onSelect}
                content="---\nname: review\ndescription: global loser\n---\nGlobal body"
                frontmatter={{ name: "review", description: "global loser" }}
                body="Global body"
                contentEditable
                onSaveSkill={onSave}
                onDeleteSkill={onDelete}
            />,
        );

        assert.ok(
            document
                .querySelector(".skills-detail-description")
                ?.textContent?.includes("global loser"),
        );
        assert.equal(document.querySelectorAll(".skills-list-item[aria-current=true]").length, 1);
        assert.ok(screen.getByText("/repo/.taco/skills/review/SKILL.md"));
        fireEvent.click(screen.getByRole("button", { name: /review workspace winner/ }));
        assert.deepEqual(onSelect.mock.calls[0], [
            "review",
            "workspace:/repo/.taco/skills/review/SKILL.md",
        ]);

        fireEvent.click(screen.getByText("skills.form.editTitle"));
        fireEvent.click(screen.getByText("skills.form.save"));
        await waitFor(() => assert.equal(onSave.mock.calls.length, 1));
        const saved = onSave.mock.calls[0]?.[0] as { layer?: unknown } | undefined;
        assert.deepEqual(saved?.layer, { layer: "global" });

        fireEvent.click(screen.getByText("skills.form.delete"));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(dialog.querySelector(".ui-modal-actions button:last-child") as Element);
        await waitFor(() =>
            assert.deepEqual(onDelete.mock.calls, [["review", { layer: "global" }]]),
        );
    });

    it("shows the existing main-checkout fallback metadata for linked worktrees", () => {
        render(<SkillsPane {...props} worktreeFallbackPath="/repo/main" />);
        assert.ok(screen.getByText("configModal.worktreeFallbackNotice"));
    });
});
