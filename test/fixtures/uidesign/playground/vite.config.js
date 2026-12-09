import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

const root = fileURLToPath(new URL(".", import.meta.url));
// Every protos/<id>/index.html is a page of its own (omem puts a prototype's page there).
const pages = Object.fromEntries(
  readdirSync(resolve(root, "protos"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(resolve(root, "protos", d.name, "index.html")))
    .map((d) => [d.name, resolve(root, "protos", d.name, "index.html")]),
);

export default defineConfig({
  // omem's preview serves the dev server under /pv/<id>/ and says so here.
  base: process.env.OMEM_PREVIEW_BASE || "/",
  plugins: [vue()],
  build: { rollupOptions: { input: { index: resolve(root, "index.html"), ...pages } } },
});
