/** Files imported with `with { type: "file" }` resolve to a path: on disk from source, inside the embedded filesystem in a compiled binary. */
declare module "*.icns" {
  const path: string;
  export default path;
}
