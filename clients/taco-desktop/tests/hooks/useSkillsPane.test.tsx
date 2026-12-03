import type {
    SkillContentResult,
    SkillEntry,
    SkillsListParams,
    SkillsListResult,
} from "@taco-ai/protocol";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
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
        source: "user",
        layer: { layer: "associated", associatedDir: dir },
        filePath: `${dir}/.taco/skills/shared/SKILL.md`,
        editable: true,
    };
}

function makeClient() {
    const skillsList = vi.fn(async (params: SkillsListParams): Promise<SkillsListResult> => {
        const dir = params.dir ?? associatedA;
        return { skills: [skillFor(dir)], associatedDirs: [associatedA, associatedB] };
    });
    const skillContent = vi.fn(
        async (params: { dir?: string }): Promise<SkillContentResult> => ({
            content: `---\nname: shared\ndescription: definition from ${params.dir}\n---\nbody from ${params.dir}`,
            frontmatter: { name: "shared", description: `definition from ${params.dir}` },
            body: `body from ${params.dir}`,
        }),
    );
    const client = { skillsList, skillContent } as unknown as TacoClient;
    return { client, skillsList, skillContent };
}

describe("useSkillsPane associated directory identity", () => {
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
            expect.objectContaining({ scope: "associated", dir: associatedA }),
        );
        expect(fixture.skillContent).toHaveBeenCalledWith(
            expect.objectContaining({ scope: "associated", dir: associatedA }),
        );

        view.rerender({ dir: associatedB });
        await waitFor(() =>
            expect(view.result.current.skills[0]?.description).toBe(
                `definition from ${associatedB}`,
            ),
        );
        await waitFor(() => expect(view.result.current.skillBody).toBe(`body from ${associatedB}`));
        expect(fixture.skillsList).toHaveBeenCalledWith(
            expect.objectContaining({ scope: "associated", dir: associatedB }),
        );
        expect(fixture.skillContent).toHaveBeenCalledWith(
            expect.objectContaining({ layer: { layer: "associated", associatedDir: associatedB } }),
        );
    });
});
