import { strict as assert } from "node:assert";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { SkillsPane, type SkillsPaneProps } from "../../src/views/SkillsPane";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({ t: (key: string) => key, i18n: { language: "en" } })),
}));

afterEach(cleanup);

const base: SkillsPaneProps = {
    skills: [
        {
            name: "review",
            description: "Review changes carefully",
            source: "user",
            scope: "associated",
            associatedDir: "/shared",
            filePath: "/shared/.taco/skills/review/SKILL.md",
            editable: true,
        },
        {
            name: "builtin-skill",
            description: "Shipped with Taco",
            source: "builtin",
            filePath: "/builtin/skills/builtin-skill/SKILL.md",
        },
    ],
    totalCount: 2,
    skillsError: null,
    query: "",
    onQueryChange: () => {},
    diagnostics: [],
    selectedName: "review",
    onSelect: () => {},
    content: "---\nname: review\ndescription: Review changes carefully\n---\nBody",
    frontmatter: {
        name: "review",
        description: "Review changes carefully",
    },
    body: "Body",
    contentLoading: false,
    contentError: null,
};

describe("SkillsPane editing", () => {
    it("offers the editor for an editable skill and hides it for a read-only one", () => {
        render(<SkillsPane {...base} onSaveSkill={async () => {}} />);
        assert.ok(screen.getByText("skills.form.editTitle"));

        cleanup();
        render(<SkillsPane {...base} selectedName="builtin-skill" onSaveSkill={async () => {}} />);
        assert.equal(screen.queryByText("skills.form.editTitle"), null);
    });

    it("prefills the form from the skill's frontmatter", () => {
        render(<SkillsPane {...base} onSaveSkill={async () => {}} />);
        fireEvent.click(screen.getByText("skills.form.editTitle"));

        const name = screen.getByLabelText("skills.form.name") as HTMLInputElement;
        assert.equal(name.value, "review");
        const body = screen.getByLabelText("skills.form.body") as HTMLTextAreaElement;
        assert.match(body.value, /Body/);
    });

    it("locks an existing skill's scope and associated directory", () => {
        render(<SkillsPane {...base} onSaveSkill={async () => {}} />);
        fireEvent.click(screen.getByText("skills.form.editTitle"));

        const scope = screen.getByLabelText("skills.form.scope") as HTMLButtonElement;
        const dir = screen.getByLabelText("skills.form.associatedDir") as HTMLButtonElement;
        assert.equal(scope.disabled, true);
        assert.equal(dir.disabled, true);
    });

    it("locks a new skill to the layer it was created from", () => {
        render(<SkillsPane {...base} editorScope="workspace" onSaveSkill={async () => {}} />);
        // The create entry point sits in the list header, left of the search box.
        fireEvent.click(screen.getByRole("button", { name: "skills.form.newTitle" }));

        // The layer comes from the tab the user is on, so the form does not
        // offer a second choice.
        assert.equal(screen.queryByLabelText("skills.form.scope"), null);
    });

    it("offers no creation in the aggregate view, which has no layer of its own", () => {
        render(<SkillsPane {...base} onSaveSkill={async () => {}} />);
        assert.equal(screen.queryByRole("button", { name: "skills.form.newTitle" }), null);
    });

    it("keeps creation out of the detail column", () => {
        render(<SkillsPane {...base} editorScope="workspace" onSaveSkill={async () => {}} />);
        const detail = document.querySelector(".skills-detail") as HTMLElement;
        assert.equal(within(detail).queryByText("skills.form.newTitle"), null);
        assert.ok(within(detail).getByText("skills.form.editTitle"));
    });

    it("offers creation in the directory layer and hides it in the read-only builtin layer", () => {
        render(<SkillsPane {...base} editorScope="workspace" onSaveSkill={async () => {}} />);
        const header = document.querySelector(".pane-header") as HTMLElement;
        assert.ok(within(header).getByRole("button", { name: "skills.form.newTitle" }));

        cleanup();
        render(<SkillsPane {...base} editorScope="builtin" onSaveSkill={async () => {}} />);
        assert.equal(screen.queryByRole("button", { name: "skills.form.newTitle" }), null);
    });

    it("lets a new associated skill pick which granted directory it lands in", () => {
        render(
            <SkillsPane
                {...base}
                editorScope="associated"
                associatedDirs={["/shared", "/server-root"]}
                onSaveSkill={async () => {}}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "skills.form.newTitle" }));

        const dir = screen.getByLabelText("skills.form.associatedDir") as HTMLButtonElement;
        assert.equal(dir.disabled, false);
        // Defaults to the first granted directory; the dropdown switches it.
        assert.ok(document.body.textContent?.includes("/shared"));
    });

    it("reports same-name overrides beside the count instead of above the list", () => {
        render(
            <SkillsPane
                {...base}
                diagnostics={[
                    { code: "duplicate_name", message: "shadowed", path: "/shared/a" },
                    { code: "duplicate_name", message: "shadowed", path: "/shared/b" },
                ]}
                onSaveSkill={async () => {}}
            />,
        );
        const header = document.querySelector(".pane-header") as HTMLElement;
        const note = within(header).getByRole("status");
        assert.equal(note.textContent, "activity.skillsDiagnosticsOverrideTitle");
        // The list body keeps its height: nothing was inserted above the cards.
        assert.equal(document.querySelectorAll(".skills-diagnostics--info").length, 0);
    });

    it("saves the edited skill with the associated directory it lives in", async () => {
        const saved: unknown[] = [];
        render(
            <SkillsPane
                {...base}
                layer={{ layer: "associated", associatedDir: "/server-root" }}
                contentEditable
                associatedDirs={["/shared", "/server-root"]}
                onSaveSkill={async (value) => {
                    saved.push(value);
                }}
            />,
        );
        fireEvent.click(screen.getByText("skills.form.editTitle"));

        const description = screen.getByLabelText(
            "skills.form.descriptionLabel",
        ) as HTMLInputElement;
        fireEvent.change(description, { target: { value: "Updated description" } });
        fireEvent.click(screen.getByText("skills.form.save"));

        assert.equal(saved.length, 1);
        const value = saved[0] as { scope: string; dir?: string; description: string };
        assert.equal(value.scope, "associated");
        assert.equal(value.dir, "/server-root");
        assert.equal(value.description, "Updated description");
    });

    it("refuses to save a skill whose body is empty", () => {
        render(<SkillsPane {...base} content="" body="" onSaveSkill={async () => {}} />);
        fireEvent.click(screen.getByText("skills.form.editTitle"));
        const save = screen.getByText("skills.form.save") as HTMLButtonElement;
        assert.equal(save.disabled, true);
    });
});
