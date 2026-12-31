import { editConfigDocument, readConfigDocument } from "../core/config.ts";
import { HttpError } from "../core/util.ts";
import { contextDeclaration, contextDeclarations, registeredContextConsumers } from "../kernel/modules/context-registry.ts";
import { contextSchema, resolveContextState, type ContextState } from "../kernel/modules/context-state.ts";
import { modules, resolveDisabled } from "../kernel/modules/host.ts";
import { moduleEnabled, modulesSchema } from "../kernel/modules/switch.ts";
import "./context-list.ts";

/** Resolve from the saved switches without changing the running service's module/context snapshot. */
function view(raw: Record<string, unknown>, current?: ContextState) {
  const context = contextSchema.safeParse(raw.context);
  const moduleConfig = modulesSchema.safeParse(raw.modules);
  if (!context.success || !moduleConfig.success) throw new HttpError(409, "已保存的模块或种类开关格式有误");
  const list = modules();
  const declarations = contextDeclarations();
  const { off: modulesOff, unknown: unknownModules } = resolveDisabled(list, moduleConfig.data.disabled);
  const next = resolveContextState({
    contexts: declarations, modules: list.map(m => m.id), modulesOff: new Set(modulesOff.keys()), disabled: context.data.disabled,
    consumers: [...registeredContextConsumers(), ...list.flatMap(m => (m.consumers ?? []).map(consumer => ({ owner: m.id, consumer, module: m.id })))],
  });
  const inFile = new Set(context.data.disabled);
  const running = new Map(current?.off.map(k => [k.id, k.reason]));
  const planned = new Map(next.off.map(k => [k.id, k.reason]));
  const kinds = declarations.map(({ owner, declaration: { id, label, switchable, requires, object } }) => {
    const reason = planned.get(id) ?? null;
    return {
      id, label, owner, switchable, requires: [...(requires ?? [])],
      ...(object && { object }),
      configuredEnabled: !inFile.has(id),
      ...(current && { effectiveEnabled: !running.has(id), effectiveReason: running.get(id) ?? null }),
      nextEnabled: reason === null, nextReason: reason,
      ...(reason === "module" && { blockedBy: modulesOff.get(owner)?.because ?? owner }),
    };
  });
  const named = new Set(moduleConfig.data.disabled);
  const moduleRows = list.map(({ id, label, description, requires }) => ({
    id, label, description: description ?? "", requires: [...(requires ?? [])],
    configuredEnabled: !named.has(id),
    ...(current && { effectiveEnabled: moduleEnabled(id) }),
    nextEnabled: !modulesOff.has(id),
    ...(modulesOff.get(id)?.because && { blockedBy: modulesOff.get(id)!.because }),
  }));
  return {
    modules: moduleRows, unknownModules, kinds, unknown: next.unknown, refused: next.refused,
    ...(current && { restartRequired: kinds.some(k => k.effectiveReason !== k.nextReason) || moduleRows.some(m => m.effectiveEnabled !== m.nextEnabled) }),
  };
}

export type ContextSettings = ReturnType<typeof view>;

export function contextSettings(home: string, current?: ContextState): ContextSettings {
  return view(readConfigDocument(home), current);
}

export async function changeContext(home: string, id: string, enabled: boolean, current?: ContextState) {
  const entry = contextDeclaration(id);
  if (!entry) throw new HttpError(400, `没有知识种类 ${id}`);
  if (!entry.declaration.switchable) throw new HttpError(400, `核心种类 ${id} 不可切换`);
  return editConfigDocument(home, raw => {
    const stored = contextSchema.safeParse(raw.context);
    if (!stored.success) throw new HttpError(409, "已保存的种类开关格式有误");
    const old = stored.data.disabled;
    const configuredEnabled = !old.includes(id);
    const changed = enabled !== configuredEnabled;
    if (changed) {
      const disabled = enabled ? old.filter(x => x !== id) : [...old, id];
      raw.context = { ...(raw.context as Record<string, unknown> | undefined), disabled };
    }
    return { changed, result: { changed, ...view(raw, current) } };
  });
}

/** Saves one module's switch in `modules.disabled`. Like a kind's, it takes effect at the next start. */
export async function changeModule(home: string, id: string, enabled: boolean, current?: ContextState) {
  if (!modules().some(m => m.id === id)) throw new HttpError(400, `没有模块 ${id}`);
  return editConfigDocument(home, raw => {
    const stored = modulesSchema.safeParse(raw.modules);
    if (!stored.success) throw new HttpError(409, "已保存的模块开关格式有误");
    const old = stored.data.disabled;
    const changed = enabled === old.includes(id);
    if (changed) raw.modules = { ...(raw.modules as Record<string, unknown> | undefined), disabled: enabled ? old.filter(x => x !== id) : [...old, id] };
    return { changed, result: { changed, ...view(raw, current) } };
  });
}
