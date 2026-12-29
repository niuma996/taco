# Writing a Taco extension

Taco extensions are trusted JavaScript modules that run inside the sidecar. Use
[`@taco-ai/extension-api`](../packages/extension-api) for TypeScript declarations.
The sidecar passes the API to the extension's default export. A JavaScript
extension does not need to install the type package.

## Try the example

[`examples/extension-minimal`](../examples/extension-minimal) adds a reply-style
preference to local workspaces. It has one boolean setting and uses no tools,
network requests, or model API calls of its own.

`@taco-ai/extension-api` publishes with Taco. The example depends on `>=0.4.4`,
so a later 0.5.0 release still matches. Until that package is on npm, `npm install`
in the example cannot resolve it; build the workspace package with
`pnpm extension-api:build` and temporarily set the dependency to
`file:../../packages/extension-api`.

```bash
cd examples/extension-minimal
npm install
npm run build
npm pack
```

For npm discovery, install the generated tarball under `$TACO_HOME/extensions`
(default: `~/.taco/extensions`):

```bash
mkdir -p "${TACO_HOME:-$HOME/.taco}/extensions"
cd "${TACO_HOME:-$HOME/.taco}/extensions"
npm install /path/to/taco-extension-minimal-0.1.0.tgz
```

Add the package name to `extensions` in `$TACO_HOME/taco.json` and merge in the
configuration below:

```json
{
  "extensions": ["taco-extension-minimal"],
  "extensionConfig": {
    "taco-extension-minimal": { "noteEnabled": true }
  }
}
```

For directory discovery, put `package.json` and `dist/` in a direct child
folder named `taco-extension-minimal` under `$TACO_HOME/extensions`. Directory
plugins are discovered automatically and use the folder name as their identity.
Use one installation method at a time when testing a plugin. Restart the
background service, open a workspace, and check the plugin details. The
`extensions.status` RPC with `{ "workspace": "<workspace-id>" }` reports
contributions for an already active workspace.

Set `noteEnabled` to `false` to keep the example loaded without its prompt
contribution. Add `taco-extension-minimal` to `disabledExtensions` to disable it
entirely. Both changes take effect after restart.

## Manifest and permissions

In `package.json`, set `name`, `version`, `type: "module"`, `main` (compiled
JavaScript), and `taco`. The `taco` object requires `apiVersion: "1"` and a
`permissions` array. Optional fields include `description`, `whenToUse`,
`configSchema`, and `skipOnIm`. If the package has an `exports` map, expose
`"./package.json": "./package.json"` for npm discovery. Keep `main` even
with an `exports` map: Taco uses it to find the entry. Use `ExtensionModule`
for the default export, e.g. `const activate: ExtensionModule = (api) => { … }`.

| Permission | Contribution |
|---|---|
| `context` | Context Hook or workspace activation status probe |
| `toolCall` / `toolResult` | Intercept a tool invocation / transform a tool result |
| `tools` | Resident tools and deferred candidates; declare `fileAccess` for file arguments |
| `systemPrompt` | Add a section to the system prompt |
| `tags` | Register a custom message tag |
| `commandPermissions` | Workspace shell allow rules |
| `lifecycle` | Session activators, run-end hooks, and disposers |
| `channels` | Register a custom IM channel type via `registerChannelType` |

Declare only the permissions you use. The host ignores unauthorized
registrations or workspace contributions and reports them in diagnostics.
Permissions control registration through the Taco API; they do not sandbox
Node.js code. Only install extensions you trust. A factory error rolls back its
registrations; the host cannot undo unrelated effects such as writes performed
by the extension. Keep startup registration synchronous where possible.

## Lifetime, tools, and IM

- **Startup:** The factory runs at service startup. Use it to register
  capabilities or activators. Do not hold workspace or session state here.
- **Workspace:** An activator receives `cwd`, `isIm`, and frozen `config`.
  Return contributions only when they apply, or `undefined` to contribute
  nothing. A status probe is read-only: the settings UI can call it more than
  once. `taco.skipOnIm: true` skips this activator in IM workspaces; it does not
  skip startup registrations or independently registered session activators.
- **Session:** A session activator receives `sessionId`, `sessionKind`, `cwd`,
  `isIm`, and the plugin's configuration. A run-end Hook receives those fields
  plus `status` (`completed`, `failed`, or `aborted`). Check `isIm` explicitly
  when a session contribution should be local only.
- **Cleanup:** Put cleanup functions in `disposers` for the scope that owns
  the resources. Keep them idempotent and bounded. An async run-end Hook or
  disposer may outlive the five-second cleanup budget for its scope.

For tools, use `TacoTool`, `TacoToolContext`, and `ExtensionToolCandidate` from
`@taco-ai/extension-api`. The injected context gives the tool workspace and
session identity and an execution environment. Internal Sidecar fields such
as the self-RPC dispatcher, job actor, and worktree operations are outside the
author contract. A candidate's `load()` can run when the client lists schemas:
keep that path cheap and defer expensive work to `execute()`.

## Configuration and diagnostics

The host validates `extensionConfig[extensionName]` against the plugin's
`configSchema`, then supplies frozen values to the factory and activators.
JSON Schema `default` describes the setting in the UI and does not fill runtime
values. Apply defaults in your own code, as the example does.

Declare simple properties (`boolean`, `string`, `number`, `integer`, or a
same-type `enum`) for the generated desktop form. Provide `title` and
`description` in the schema, and localized overrides in `x-i18n`. Sensitive
fields should use `writeOnly: true` or `format: "password"`; avoid logging
configuration values. Object, array, and composed schemas are edited in
`taco.json`. Changes to configuration or enablement require a restart.

The plugin page separates startup registrations from workspace contributions
and shows pending changes and startup failures. A workspace activator failure
appears only for that workspace; session activation failures are logged.
