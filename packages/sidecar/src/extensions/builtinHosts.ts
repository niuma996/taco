import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WorkspaceContextTags } from "@taco-ai/builtin-extensions/contract";
import type { GitContextHost } from "@taco-ai/builtin-extensions/git-context";
import type { ProjectManifestsHost } from "@taco-ai/builtin-extensions/project-manifests";
import { HIDDEN_WINDOWS_SPAWN } from "../lib/hiddenWindowsSpawn.ts";
import { scrubbedProcessEnv } from "../runtime/models/providerKeyStore.ts";
import { appendUserTag } from "../tags/appendUserTag.ts";
import { escapeTagText, tagWrap } from "../tags/builder.ts";
import {
    listSearchFiles,
    MANIFEST_SAFE_DEFAULT_IGNORES,
    relativeSearchPath,
} from "../workspace/workspaceSearch.ts";

const execFileAsync = promisify(execFile);

const workspaceTags: WorkspaceContextTags = {
    escapeTagText,
    appendWorkspaceTag(messages, name, body, attrs) {
        appendUserTag(
            messages,
            tagWrap(name, body, { source: "workspace", ...attrs }),
            "external-data",
        );
    },
};

export const gitContextHost: GitContextHost = {
    ...workspaceTags,
    runGit(args, options) {
        return execFileAsync("git", args, {
            ...options,
            env: scrubbedProcessEnv(),
            ...HIDDEN_WINDOWS_SPAWN,
        });
    },
};

export const projectManifestsHost: ProjectManifestsHost = {
    ...workspaceTags,
    async listManifestPaths(cwd, patterns) {
        const matches = await listSearchFiles(patterns, {
            root: cwd,
            ignores: MANIFEST_SAFE_DEFAULT_IGNORES,
        });
        return matches.map((path) => relativeSearchPath(cwd, path));
    },
};
