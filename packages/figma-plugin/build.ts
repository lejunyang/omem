/**
 * Build omem's Figma plugin into dist/: manifest.json, code.js (the main thread, one file) and ui.html
 * (the window, script and style inline). The omem address is a build parameter (it differs per
 * deployment and is never written in the repository):
 *
 *   OMEM_URL=https://omem.example.com pnpm --filter omem-figma-plugin run build
 *
 * Only https is accepted; `http://localhost:<port>` is allowed for local development and goes into
 * `devAllowedDomains`. OMEM_DEV_URL adds a local address beside an https one. OMEM_FIGMA_PLUGIN_ID is
 * the id Figma gives when the plugin is published (the manifest needs one; a placeholder otherwise).
 *
 * Uses vite (already in the repository's root dependencies), no other tooling.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** An omem address as a plugin may use it: `{ origin, local }`; throws with what is wrong. */
export function omemTarget(raw: string | undefined): { origin: string; local: boolean } {
  if (!raw?.trim()) throw new Error("要给 omem 的地址：OMEM_URL=https://omem.example.com pnpm --filter omem-figma-plugin run build");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error(`OMEM_URL 不是地址：${raw}`); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol === "https:") return { origin: url.origin, local };
  if (url.protocol === "http:" && local) return { origin: url.origin, local: true };
  throw new Error(`OMEM_URL 要用 https（本机调试可以用 http://localhost:端口）：${raw}`);
}

export type Manifest = {
  name: string; id: string; api: string; main: string; ui: string; editorType: string[]; documentAccess: string;
  enablePrivatePluginApi: boolean; networkAccess: { allowedDomains: string[]; devAllowedDomains?: string[]; reasoning: string };
};

/** The manifest for an omem address (and an optional local one for development). */
export function manifestFor(url: string, opts: { devUrl?: string; id?: string } = {}): Manifest {
  const main = omemTarget(url);
  const dev = opts.devUrl ? omemTarget(opts.devUrl) : null;
  if (dev && !dev.local) throw new Error("OMEM_DEV_URL 只能是本机地址（http://localhost:端口）");
  const allowed = main.local ? ["none"] : [main.origin];
  const devDomains = [...(main.local ? [main.origin] : []), ...(dev ? [dev.origin] : [])];
  return {
    name: "omem",
    id: opts.id?.trim() || "omem-figma-plugin-dev",
    api: "1.0.0",
    main: "code.js",
    ui: "ui.html",
    editorType: ["figma"],
    // Pages load when the plugin asks for them (required of new plugins).
    documentAccess: "dynamic-page",
    // figma.fileKey: only for plugins published privately in an organization.
    enablePrivatePluginApi: true,
    networkAccess: {
      allowedDomains: allowed,
      ...(devDomains.length ? { devAllowedDomains: devDomains } : {}),
      reasoning: "插件只连本团队部署的 omem：取任务、交回结果。",
    },
  };
}

/** The window's HTML with its script and style inline; `</script` in the bundle cannot end the tag early. */
export function inlineHtml(template: string, css: string, js: string): string {
  return template.replace("/*STYLE*/", () => css.replace(/<\/style/gi, "<\\/style")).replace("/*SCRIPT*/", () => js.replace(/<\/script/gi, "<\\/script"));
}

async function bundle(entry: string, define: Record<string, string>): Promise<string> {
  const { build } = await import("vite");
  const out = await build({
    configFile: false,
    logLevel: "warn",
    root: here,
    define,
    build: {
      write: false,
      emptyOutDir: false,
      // Figma's sandbox: keep to syntax every version of it runs.
      target: "es2017",
      minify: true,
      lib: { entry, formats: ["iife"], name: "omem" },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const first = (Array.isArray(out) ? out[0] : out) as { output: { type: string; code?: string }[] };
  const chunk = first.output.find((o) => o.type === "chunk");
  if (!chunk?.code) throw new Error(`没有打出 ${entry}`);
  return chunk.code;
}

export async function buildPlugin(env: NodeJS.ProcessEnv = process.env, outDir = join(here, "dist")) {
  const manifest = manifestFor(env.OMEM_URL ?? "", { devUrl: env.OMEM_DEV_URL, id: env.OMEM_FIGMA_PLUGIN_ID });
  const { version } = JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { version: string };
  const base = omemTarget(env.OMEM_URL).origin;
  const define = { __OMEM_URL__: JSON.stringify(base), __PLUGIN_VERSION__: JSON.stringify(version) };
  const code = await bundle(join(here, "src/code.ts"), define);
  const ui = await bundle(join(here, "src/ui.ts"), define);
  const html = inlineHtml(readFileSync(join(here, "src/ui.html"), "utf8"), readFileSync(join(here, "src/ui.css"), "utf8"), ui);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(outDir, "code.js"), code);
  writeFileSync(join(outDir, "ui.html"), html);
  return { outDir, manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPlugin().then(
    (r) => console.log(`已打包到 ${r.outDir}（omem 地址 ${r.manifest.networkAccess.allowedDomains.concat(r.manifest.networkAccess.devAllowedDomains ?? []).filter((d) => d !== "none").join("、")}）`),
    (e) => { console.error((e as Error).message); process.exit(1); },
  );
}
