import type {
    SkillContentResult,
    SkillEntry,
    SkillsListParams,
    SkillsListResult,
} from "@taco-ai/protocol";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSkillsPane } from "../../src/hooks/useSkillsPane";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { queryWrapper } from "../helpers/queryWrapper";

afterEach(cleanup);

const workspace = "/repo";
const associatedA = "/shared-a";
const associatedB = "/shared-b";

function skillFor(dir: string): SkillEntry {
    return {
        name: "shared",
        description: `definition from ${dir}`,
        layer: { layer: "associated", associatedDir: dir },
        filePath: `${dir}/.taco/skills/shared/SKILL.md`,
        editable: true,
    };
}

function makeClient() {
    const skillsList = vi.fn(async (params: SkillsListParams): Promise<SkillsListResult> => {
        const dir =
            params.layer?.layer === "associated" && params.layer.associatedDir !== undefined
                ? params.layer.associatedDir
                : associatedA;
        return { skills: [skillFor(dir)], associatedDirs: [associatedA, associatedB] };
    });
    const skillContent = vi.fn(
        async (params: {
            layer?: { layer: string; associatedDir?: string };
        }): Promise<SkillContentResult> => {
            const dir =
                params.layer?.layer === "associated" ? params.layer.associatedDir : undefined;
            return {
                content: `---\nname: shared\ndescription: definition from ${dir}\n---\nbody from ${dir}`,
                frontmatter: { name: "shared", description: `definition from ${dir}` },
                body: `body from ${dir}`,
            };
        },
    );
    const client = { skillsList, skillContent } as unknown as TacoClient;
    return { client, skillsList, skillContent };
}

describe("useSkillsPane associated directory identity", () => {
    it("selects same-name effective entries by layer and file identity", async () => {
        const entries: SkillEntry[] = [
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
        ];
        const skillsList = vi.fn(async () => ({ skills: entries, diagnostics: [] }));
        const skillContent = vi.fn(async (params: { filePath: string }) => ({
            content: params.filePath,
            frontmatter: {},
            body: params.filePath,
        }));
        const client = { skillsList, skillContent } as unknown as TacoClient;
        const view = renderHook(() => useSkillsPane(client, true, "/repo", "effective"), {
            ...queryWrapper(),
        });
        await waitFor(() => expect(view.result.current.skillBody).toBe(entries[0].filePath));

        expect(view.result.current.setSelectedSkillKey).toBeTypeOf("function");
        act(() =>
            view.result.current.setSelectedSkillKey("global:/global/.taco/skills/review/SKILL.md"),
        );

        await waitFor(() => expect(view.result.current.skillBody).toBe(entries[1].filePath));
        expect(view.result.current.selectedSkillName).toBe("review");
        expect(skillContent).toHaveBeenLastCalledWith(
            expect.objectContaining({ filePath: entries[1].filePath, layer: { layer: "global" } }),
        );
    });

    it("keeps the edited shadowed entry selected after saving a same-name skill", async () => {
        const entries: SkillEntry[] = [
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
        ];
        const skillsList = vi.fn(async () => ({ skills: entries, diagnostics: [] }));
        const skillsWrite = vi.fn(async () => ({ ok: true as const }));
        const skillContent = vi.fn(async (params: { filePath: string }) => ({
            content: params.filePath,
            frontmatter: {},
            body: params.filePath,
        }));
        const client = { skillsList, skillsWrite, skillContent } as unknown as TacoClient;
        const view = renderHook(() => useSkillsPane(client, true, "/repo", "effective"), {
            ...queryWrapper(),
        });
        await waitFor(() => expect(view.result.current.skillBody).toBe(entries[0].filePath));

        act(() =>
            view.result.current.setSelectedSkillKey("global:/global/.taco/skills/review/SKILL.md"),
        );
        await waitFor(() => expect(view.result.current.skillBody).toBe(entries[1].filePath));

        await act(async () => {
            await view.result.current.saveSkill({
                layer: { layer: "global" },
                name: "review",
                description: "edited global skill",
                body: "edited body",
            });
        });

        // The save must not fall back to the same-name entry in another layer.
        await waitFor(() =>
            expect(view.result.current.selectedSkillKey).toBe(
                "global:/global/.taco/skills/review/SKILL.md",
            ),
        );
        expect(view.result.current.skillBody).toBe(entries[1].filePath);
    });

    it("keeps same-name skills tied to the selected associated directory", async () => {
        const fixture = makeClient();
        const options = queryWrapper();
        const view = renderHook(
            ({ dir }: { dir: string }) =>
                useSkillsPane(fixture.client, true, workspace, "associated", dir),
            { ...options, initialProps: { dir: associatedA } },
        );

        await waitFor(() =>
            expect(view.result.current.skills[0]?.description).toBe(
                `definition from ${associatedA}`,
            ),
        );
        await waitFor(() => expect(view.result.current.skillBody).toBe(`body from ${associatedA}`));
        expect(fixture.skillsList).toHaveBeenCalledWith(
            expect.objectContaining({ layer: { layer: "associated", associatedDir: associatedA } }),
        );
        expect(fixture.skillContent).toHaveBeenCalledWith(
            expect.objectContaining({ layer: { layer: "associated", associatedDir: associatedA } }),
        );

        view.rerender({ dir: associatedB });
        await waitFor(() =>
            expect(view.result.current.skills[0]?.description).toBe(
                `definition from ${associatedB}`,
            ),
        );
        await waitFor(() => expect(view.result.current.skillBody).toBe(`body from ${associatedB}`));
        expect(fixture.skillsList).toHaveBeenCalledWith(
            expect.objectContaining({ layer: { layer: "associated", associatedDir: associatedB } }),
        );
        expect(fixture.skillContent).toHaveBeenCalledWith(
            expect.objectContaining({ layer: { layer: "associated", associatedDir: associatedB } }),
        );
    });
});
