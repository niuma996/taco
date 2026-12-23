/**
 * Slash-normalized NodeExecutionEnv wrapper: rewrites Windows backslash paths in FileInfo path/name to '/'.
 * pi relativeEnvPath compares startsWith(root + '/') — unnormalized resolve() backslashes break match, fallback strips leading '/' leaving absolute path which `ignore` rejects ('path.relative()' error). Keeps name aligned with path.
 */

import type { FileError, FileInfo, Result } from "../pi/node.ts";
import { NodeExecutionEnv } from "../pi/node.ts";
import type { Context } from "../pi/types.ts";

/** Normalize one FileInfo's `path` + `name` to forward slashes. */
function normalizeFileInfo(info: FileInfo): FileInfo {
    const normalizedPath = info.path.replace(/\\/g, "/");
    return {
        ...info,
        path: normalizedPath,
        // Derive the leaf name after normalizing separators.
        name: normalizedPath.split("/").pop() ?? info.name,
    };
}

export class SlashNormalizedExecutionEnv extends NodeExecutionEnv {
    override async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
        const result = await super.listDir(path, context);
        if (!result.ok) return result;
        return { ok: true, value: result.value.map(normalizeFileInfo) };
    }

    override async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
        const result = await super.fileInfo(path, context);
        if (!result.ok) return result;
        return { ok: true, value: normalizeFileInfo(result.value) };
    }

    override async canonicalPath(
        path: string,
        context: Context,
    ): Promise<Result<string, FileError>> {
        const result = await super.canonicalPath(path, context);
        if (!result.ok) return result;
        return { ok: true, value: result.value.replace(/\\/g, "/") };
    }
}
