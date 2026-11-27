# Bundled Taco extensions

This private workspace package owns the built-in extension implementations and
skills. Sidecar bundles them into the portable runtime and decides how and when
to register them. Each manifest keeps its existing plugin name and version.

Built-ins use the authoring types from `@taco-ai/extension-api` plus a private
registration contract. Git, project search, and redaction receive the host
operations they need from Sidecar; this package never imports Sidecar source.
Skill directories under `src/<name>/skills` are copied to the runtime's
`extensions/builtin/<name>/skills`. The PDF edit engine is emitted as a
separate lazy bundle; PDF reading remains owned by Sidecar.
