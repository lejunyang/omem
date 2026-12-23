import type { App } from "../../../../src/core/app.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import type { MaterialFilterSetting } from "../../../../src/kernel/config/materials.ts";
import type { MaterialBatch, MaterialFilter, MaterialVerdict } from "../../../../packages/plugin-sdk/material.ts";

/** 在进程内登记一个材料处理，并按给的设置打开。`seen` 是它看到的每一批。 */
export function addFilter(app: App, def: Partial<Omit<MaterialFilter, "check">> & { check?: (item: { id: string; text: string }, batch: MaterialBatch) => Omit<MaterialVerdict, "id"> }, setting: Partial<MaterialFilterSetting> = { on: "all" }) {
  const seen: MaterialBatch[] = [], undo: (() => void)[] = [];
  const full = { id: "test", label: "测试处理", kinds: ["chat", "doc", "web", "note", "event", "meeting"], moments: ["collect", "share"], can: ["skip", "store", "scope", "redact", "text", "tags"], ...def } as Omit<MaterialFilter, "check">;
  const state = { fails: null as Error | null };
  const manifest = manifestSchema.parse({ id: "fixture", name: "测试插件", permissions: { material: { kinds: full.kinds, moments: full.moments, can: full.can } } });
  registerProcessHooks(manifest, undo).materialFilter({ ...full, check: async (_ctx, batch) => {
    if (state.fails) throw state.fails;
    seen.push(batch);
    return batch.items.map((i) => ({ id: i.id, ...(def.check ?? salary)(i, batch) }));
  } });
  const { kinds, moments, can } = full, key = `fixture:${full.id}`;
  app.config.materials.filters[key] = { kinds, moments, can, label: full.label, on: "off", spaces: [], force: false, ...setting };
  return { key, seen, state, stop: () => { for (const u of undo.splice(0)) u(); } };
}
/** 遮住“月薪”后面的数字。 */
export const salary = (item: { text: string }): Omit<MaterialVerdict, "id"> => {
  const redact = [...item.text.matchAll(/月薪 (\d+)/g)].map((m) => ({ start: m.index + 3, end: m.index + m[0].length, label: "薪资" }));
  return redact.length ? { redact, tags: ["提到薪资"], reason: "提到薪资" } : {};
};
