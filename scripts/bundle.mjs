import { build } from "esbuild";
import { mkdirSync } from "node:fs";

mkdirSync("dist/bundles", { recursive: true });

// Keep virtax and gRPC/protobuf packages external because virtax loads .proto
// files from disk relative to node_modules/virtax/proto at runtime.
const external = ["virtax", "@grpc/grpc-js", "@grpc/proto-loader", "protobufjs"];

await Promise.all([
  build({
    entryPoints: ["src/host/entry.ts"],
    outfile: "dist/bundles/host.mjs",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external,
    sourcemap: true,
  }),
  build({
    entryPoints: ["src/guest/entry.ts"],
    outfile: "dist/bundles/guest.mjs",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external,
    sourcemap: true,
  }),
]);

console.log("Bundled dist/bundles/host.mjs and dist/bundles/guest.mjs");
