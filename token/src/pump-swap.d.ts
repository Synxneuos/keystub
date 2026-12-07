// Types for "@pump-fun/pump-sdk/swap": the package exposes them through its "exports" map, which this project's
// "node" module resolution does not read. Runtime (tsx / node) resolves the subpath normally.
declare module "@pump-fun/pump-sdk/swap" {
  export * from "@pump-fun/pump-sdk/dist/swap/index";
}
