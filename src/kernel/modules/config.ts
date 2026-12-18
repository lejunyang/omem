import type { z } from "zod";
import type { App } from "../../core/app.ts";
import { modules } from "./sync.ts";
import { moduleEnabled } from "./switch.ts";

/** Read a module's instance settings without adding its keys to the core Config type. */
export function moduleConfig<S extends z.ZodObject>(app: Pick<App, "config">, id: string, schema: S): z.infer<S> {
  if (!moduleEnabled(id)) throw new Error(`模块 ${id} 已关闭`);
  const value = (app.config as Record<string, unknown>)[id];
  return schema.parse(value === undefined ? {} : value);
}

/**
 * A module's section as the settings hold it, the module on or off: not parsed by its schema, no module code
 * started. For readers that check the few fields they need themselves (the sandbox's secret names, the meaning
 * of stored messages).
 */
export function rawModuleSection(app: Pick<App, "config">, id: string): unknown {
  return (app.config as Record<string, unknown>)[id];
}

/**
 * The environment variables the modules keep secret (`ModuleConfig.secretEnvKeys` read from the stored
 * section, `secretEnvLiterals` as declared), of every module the host knows: one turned off still keeps them
 * out of a sandboxed run, as its section and the process environment stay. A value that is not a non-empty
 * string is left out. Before the host has loaded the module list nobody can say which variables those are:
 * that throws rather than let a sandboxed run see them.
 */
export function moduleSecretEnv(app: Pick<App, "config">): string[] {
  const known = modules();
  if (!known.length) throw new Error("模块清单还没加载，不能确定沙箱里要挡住哪些密钥");
  const out: string[] = [];
  for (const m of known) {
    const config = m.config;
    if (!config?.secretEnvKeys?.length && !config?.secretEnvLiterals?.length) continue;
    const raw = rawModuleSection(app, m.id);
    const section = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    for (const field of config.secretEnvKeys ?? []) {
      const key = typeof field === "string" ? field : field.key;
      const stored = section[key];
      // A raw section can be absent. Never parse a disabled module to recover its declared default.
      const name = typeof stored === "string" || typeof field === "string" ? stored : field.defaultName;
      if (typeof name === "string" && name) out.push(name);
    }
    for (const name of config.secretEnvLiterals ?? []) if (name) out.push(name);
  }
  return [...new Set(out)];
}
