import { strict as assert } from "node:assert";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { WorkspaceAssociationsDialog } from "../../src/components/WorkspaceAssociationsDialog";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params?.workspace ? `${key}:${String(params.workspace)}` : key,
        i18n: { language: "en" },
    })),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
    open: vi.fn(async () => null),
}));

afterEach(cleanup);

/** A client stub that records what the dialog sends. */
function clientStub(entries: { path: string; grants?: { agents?: boolean; skills?: boolean } }[]) {
    const saved: unknown[] = [];
    return {
        saved,
        client: {
            workspaceAssociationsGet: async () => ({
                roots: entries.map((e) => e.path),
                entries,
            }),
            workspaceAssociationsSet: async (params: unknown) => {
                saved.push(params);
                return { roots: [], entries: [] };
            },
        } as never,
    };
}

describe("WorkspaceAssociationsDialog grants", () => {
    /** The dialog reads its list through react-query; the stub answers it. */
    function renderDialog(
        client: never,
        props: Partial<React.ComponentProps<typeof WorkspaceAssociationsDialog>> = {},
    ) {
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        });
        return render(
            <QueryClientProvider client={queryClient}>
                <WorkspaceAssociationsDialog
                    open
                    onClose={() => {}}
                    client={client}
                    workspace="/repo"
                    {...props}
                />
            </QueryClientProvider>,
        );
    }

    it("shows both grants off for a directory that has none", async () => {
        const { client } = clientStub([{ path: "/shared" }]);
        renderDialog(client);
        await vi.waitFor(() => assert.ok(screen.getByLabelText("associations.grantAgents")));
        const agents = screen.getByLabelText("associations.grantAgents");
        const skills = screen.getByLabelText("associations.grantSkills");
        assert.equal(agents.getAttribute("aria-checked"), "false");
        assert.equal(skills.getAttribute("aria-checked"), "false");
    });

    it("saves the grants the user toggled", async () => {
        const { client, saved } = clientStub([{ path: "/shared" }]);
        renderDialog(client);
        await vi.waitFor(() => assert.ok(screen.getByLabelText("associations.grantSkills")));
        fireEvent.click(screen.getByLabelText("associations.grantSkills"));
        fireEvent.click(screen.getByText("associations.save"));

        await vi.waitFor(() => assert.equal(saved.length, 1));
        const params = saved[0] as { entries: { path: string; grants?: unknown }[] };
        assert.deepEqual(params.entries, [{ path: "/shared", grants: { skills: true } }]);
    });

    it("offers the editor only for a granted directory", async () => {
        const { client } = clientStub([
            { path: "/plain" },
            { path: "/shared", grants: { skills: true } },
        ]);
        renderDialog(client, { onOpenConfiguration: () => {} });
        await vi.waitFor(() => assert.ok(screen.getByText("associations.openSkills")));
        assert.equal(screen.getAllByText("associations.openSkills").length, 1);
    });

    it("disambiguates the dialog title when another workspace shares the basename", async () => {
        const { client } = clientStub([]);
        renderDialog(client, {
            workspace: "/Users/alice/work/web",
            workspaceCwds: [
                "/Users/alice/work/web",
                "/Users/alice/personal/web",
                "/Users/alice/github/taco",
            ],
        });
        await vi.waitFor(() => assert.ok(screen.getByText("associations.title:work/web")));
    });
});
