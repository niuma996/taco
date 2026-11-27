import type { BuiltinManifest } from "@taco-ai/builtin-extensions/contract";
import { createManifest as createGitContext } from "@taco-ai/builtin-extensions/git-context";
import { manifest as officeCliManifest } from "@taco-ai/builtin-extensions/office-cli";
import { createManifest as createOutputRedaction } from "@taco-ai/builtin-extensions/output-redaction";
import { manifest as pdfEditManifest } from "@taco-ai/builtin-extensions/pdf-edit";
import { createManifest as createProjectManifests } from "@taco-ai/builtin-extensions/project-manifests";
import { redactString, redactUnknown } from "../lib/secretRedaction.ts";
import { gitContextHost, projectManifestsHost } from "./builtinHosts.ts";

export const gitContextManifest = createGitContext(gitContextHost);
export const outputRedactionManifest = createOutputRedaction({ redactString, redactUnknown });
export const projectManifestsManifest = createProjectManifests(projectManifestsHost);

/** Registration order also determines the order of built-in hooks. */
export const BUILTIN_EXTENSIONS: readonly BuiltinManifest[] = [
    outputRedactionManifest,
    gitContextManifest,
    projectManifestsManifest,
    officeCliManifest,
    pdfEditManifest,
];
