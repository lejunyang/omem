import { registerHooks } from "node:module";
// Loaded first by the experiment, before App can transitively import search.
const textIndexUrl = new URL("../src/context/search/text-index.ts", import.meta.url).href;
const searchUrl = new URL("../src/context/search/search.ts", import.meta.url).href;
export const hookedModules = new Set<string>();
export const hooks = registerHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (url !== textIndexUrl && url !== searchUrl) return loaded;
  hookedModules.add(url);
  let source = String(loaded.source);
  if (url === textIndexUrl) {
    const marker = "export async function queryText<";
    if (!source.includes(marker)) throw new Error("全文查询入口已变化，更新评测适配");
    source = source.replace(marker, "async function queryTextFallback<") + "\nexport async function queryText(...args: Parameters<typeof queryTextFallback>) { return globalThis.textIndexExperimentQuery(...args); }\n";
  } else {
    const marker = "const pool = Math.max(60, limit * 4);";
    if (!source.includes(marker)) throw new Error("候选预算入口已变化，更新评测适配");
    source = source.replace(marker, "const pool = globalThis.textIndexExperimentBudget();");
  }
  return { ...loaded, source };
} });
