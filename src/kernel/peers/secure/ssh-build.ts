import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";

// esbuild is only needed in the source checkout. npm packages ship the assembled script.
export async function sshSource() {
  const { build } = await import("esbuild");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("ssh-worker.ts", import.meta.url))],
    write: false, bundle: true, minify: true, format: "esm", platform: "node", target: "node22", metafile: true,
    plugins: [{
      name: "read-only-database",
      setup(b) {
        // The export calls the normal DB entries but never openDb or its migration registry.
        // Leave module startup (including the rest of the application) out of the remote program.
        b.onResolve({ filter: /modules\/migrations\.ts$/ }, a => ({ path: a.path, external: true, sideEffects: false }));
      },
    }],
  });
  if (Object.values(bundle.metafile.outputs).some(o => o.imports.some(i => !isBuiltin(i.path))))
    throw new Error("SSH 快照程序只能依赖 Node 内置模块");
  return bundle.outputFiles[0].text;
}
