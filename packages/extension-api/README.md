# @taco-ai/extension-api

TypeScript declarations for Taco extensions. The host passes an `ExtensionApi`
object to the module's default export. Import API types with `import type`;
the package does not start the sidecar or provide runtime registration helpers.

See the [Taco extension authoring guide](https://github.com/niuma996/taco/blob/main/docs/05-extension-authoring.md)
and [minimal example](https://github.com/niuma996/taco/tree/main/examples/extension-minimal).
The package version follows Taco releases. The separate `taco.apiVersion`
manifest field selects the loader contract and is currently `"1"`.
