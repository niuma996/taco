/** Tag identifier. Valid names must be accepted by the host tag registry. */
export type TagName = string;

/** Which phase of processing a tag applies to. */
export type TagScope = "system" | "user-context" | "user-request" | "assistant-output" | "summary";

/** How a tag's body is handled during context compression. */
export type CompressionPolicy =
    | {
          readonly kind: "pin";
          /** Optional attribute name for per-instance deduplication during
           *  compaction (e.g. `"name"` on `skill_body` so multiple distinct
           *  skills each survive compaction). Omitted = singleton per tag name. */
          readonly dedupAttr?: string;
      }
    | {
          readonly kind: "pinOnce";
          /** Optional attribute name for per-instance deduplication and
           *  consumption tracking (e.g. `"name"` on `skill_body`). */
          readonly dedupAttr?: string;
      }
    | { readonly kind: "summarize" }
    | { readonly kind: "drop" };

/** How the tag's content boundaries are determined. Sole kind — add a new variant when a real use case appears. */
export type ParserKind = { readonly kind: "xml-balanced" };

/** Immutable tag specification. */
export interface TagSpec {
    readonly name: TagName;
    readonly scope: TagScope;
    readonly compression: CompressionPolicy;
    /** Client presentation only. `quote` renders the body as cited text, not author text. */
    readonly tuiVisibility: "visible" | "hidden" | "ephemeral" | "quote";
    readonly parser: ParserKind;
    /** Human-readable description for tooling / debug output. */
    readonly description: string;
}

/** Capabilities required for a prompt section to apply to the current toolset. */
export type SystemPromptContributorTag = "skills" | "agents" | "plan" | "tasks" | "memory";

/** A section a caller wants to graft onto the assembled prompt. */
export interface SystemPromptContributor {
    prepend?: string;
    append?: string;
    /** Optional capabilities the contributor requires. The subagent rebuilder
     *  drops a contributor whose required tags are not satisfied by the
     *  child's toolset, so a read-only agent does not see a `<skill>`
     *  listing it cannot act on. */
    requires?: ReadonlyArray<SystemPromptContributorTag>;
}
