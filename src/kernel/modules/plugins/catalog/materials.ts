import { z } from "zod";
import type { MaterialBatch, MaterialPower, MaterialVerdict, ProcessApi } from "../types.ts";
import type { PluginManifest } from "../registry.ts";
import { untilAbort } from "../../../../core/util.ts";
import { materialDeclaration } from "../../../config/materials.ts";
import { declared, materialFilters } from "../../../identity/capture/filters.ts";
import { hostAccount } from "../../../identity/space-jobs.ts";
import { pluginSettings } from "../settings.ts";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/, "材料处理的 id 只能用小写字母、数字和连字符");
const short = z.string().trim().min(1).max(20);
const verdict = z.object({
  id: z.string(),
  keep: z.enum(["skip", "store"]).optional(),
  scope: z.enum(["private", "mine", "team"]).optional(),
  redact: z.array(z.object({ start: z.int().nonnegative(), end: z.int().positive(), label: short })).max(10_000).optional(),
  text: z.string().max(8_000_000).optional(),
  tags: z.array(short).max(10).optional(),
  // Shown to whoever the material belongs to; a plugin may put the content in it all the same, so not much of it.
  reason: z.string().trim().max(500).transform((s) => s.slice(0, 60)).optional(),
}).strict();

/**
 * One answer for each item and nothing it did not declare: anything wrong fails the whole batch, before any of it is
 * used. Spans come back in order.
 */
export function checkVerdicts(batch: MaterialBatch, can: readonly MaterialPower[], raw: unknown): MaterialVerdict[] {
  const list = z.array(verdict).parse(raw);
  const items = new Map(batch.items.map((i) => [i.id, i]));
  if (list.length !== items.size || new Set(list.map((v) => v.id)).size !== list.length || list.some((v) => !items.has(v.id)))
    throw new Error(`要给每一条一个结果：给了 ${items.size} 条，返回 ${list.length} 条，或编号对不上`);
  return list.map((v) => {
    const used: [unknown, MaterialPower][] = [[v.keep === "skip", "skip"], [v.keep === "store", "store"], [v.scope, "scope"], [v.redact?.length, "redact"], [v.text !== undefined, "text"], [v.tags?.length, "tags"]];
    const over = used.find(([on, power]) => on && !can.includes(power));
    if (over) throw new Error(`返回了没有声明的结果：${over[1]}`);
    if (v.text !== undefined && v.redact?.length) throw new Error("改写正文和打码只能给一样");
    const { text } = items.get(v.id)!;
    const redact = v.redact?.toSorted((a, b) => a.start - b.start);
    redact?.forEach((s, i) => {
      if (s.start >= s.end || s.end > text.length) throw new Error(`打码的位置 ${s.start}–${s.end} 超出了正文（共 ${text.length} 个字符）`);
      if (i && s.start < redact[i - 1].end) throw new Error(`打码的位置 ${s.start}–${s.end} 和前一处重叠`);
    });
    if (v.text !== undefined && !v.text.trim()) throw new Error("改写后的正文是空的：不要这一条用 keep: \"skip\"");
    return { ...v, ...(redact ? { redact } : {}) };
  });
}

export function registerMaterials(manifest: PluginManifest, undo: (() => void)[], lifetime: AbortSignal): Pick<ProcessApi, "materialFilter"> {
  return {
    materialFilter(def) {
      const allowed = manifest.permissions.material;
      if (!allowed) throw new Error("缺少 permissions.material");
      const d = materialDeclaration.parse(declared(def));
      const key = `${manifest.id}:${id.parse(def.id)}`;
      if (materialFilters.has(key) || !def.label?.trim() || typeof def.check !== "function") throw new Error(`材料处理重复或声明无效：${key}`);
      for (const part of ["kinds", "moments", "can"] as const) for (const one of d[part]) if (!(allowed[part] as string[]).includes(one)) throw new Error(`材料处理 ${key} 的 ${part} 里有 permissions.material 没声明的 ${one}`);
      materialFilters.set(key, {
        plugin: manifest.id,
        def: { id: def.id, label: def.label.trim().slice(0, 128), ...d, ...(def.onError ? { onError: def.onError } : {}) },
        async check(app, batch, signal) {
          const until = AbortSignal.any([lifetime, signal]);
          const settings = await pluginSettings(app, manifest.id, manifest.settings, (await hostAccount(app)).userId);
          return checkVerdicts(batch, d.can, await untilAbort(until, async () => def.check({ signal: until, settings }, batch)));
        },
      });
      undo.push(() => { materialFilters.delete(key); });
    },
  };
}
