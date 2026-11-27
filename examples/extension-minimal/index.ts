import type { ExtensionModule } from "@taco-ai/extension-api";

const activate: ExtensionModule = (api) => {
    api.registerWorkspaceActivator(({ config }) => {
        const noteEnabled = config.noteEnabled !== false;
        if (!noteEnabled) return undefined;
        return {
            systemPrompt: { append: "Prefer concise replies unless the user asks for detail." },
        };
    });
};

export default activate;
