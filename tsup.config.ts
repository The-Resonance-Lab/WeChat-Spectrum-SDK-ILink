import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  // The Spectrum runtime and zod are provided by the host app; the embedded
  // iLink client (src/ilink) is bundled in (it is not a published dependency).
  external: ["@spectrum-ts/core", "@spectrum-ts/core/authoring", "zod"],
});
