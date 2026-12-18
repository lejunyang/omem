import { editConfigDocument, readConfigDocument } from "../core/config.ts";
import { HttpError } from "../core/util.ts";
import { contextDeclaration, contextDeclarations, registeredContextConsumers } from "../kernel/modules/context-registry.ts";
import { contextSchema, resolveContextState, type ContextState } from "../kernel/modules/context-state.ts";
import { modules, resolveDisabled } from "../kernel/modules/host.ts";
import { modulesSchema } from "../kernel/modules/switch.ts";
import "./context-list.ts";

/** Resolve from the saved switches without changing the running service's module/context snapshot. */
function view(raw: Record<string, unknown>, current?: ContextState) {
  const context = contextSchema.safeParse(raw.context);
  const moduleConfig = modulesSchema.safeParse(raw.modules);
  if (!context.success || !moduleConfig.success) throw new HttpError(409, "已保存的模块或种类开关格式有误");
  const list = modules();
  const declarations = contextDeclarations();
  const { off: modulesOff } = resolveDisabled(list, moduleConfig.data.disabled);
  const next = resolveContextState({
    contexts: declarations, modules: list.map(m => m.id), modulesOff: new Set(modulesOff.keys()), disabled: context.data.disabled,
    consumers: [...registeredContextConsumers(), ...list.flatMap(m => (m.consumers ?? []).map(consumer => ({ owner: m.id, consumer, module: m.id })))],
  });
  const inFile = new Set(context.data.disabled);
  const running = new Map(current?.off.map(k => [k.id, k.reason]));
  const planned = new Map(next.off.map(k => [k.id, k.reason]));
  const kinds = declarations.map(({ owner, declaration: { id, label, switchable, requires } }) => {
    const reason = planned.get(id) ?? null;
    return {
      id, label, owner, switchable, requires: [...(requires ?? [])],
      configuredEnabled: !inFile.has(id),
      ...(current && { effectiveEnabled: !running.has(id), effectiveReason: running.get(id) ?? null }),
      nextEnabled: reason === null, nextReason: reason,
      ...(reason === "module" && { blockedBy: modulesOff.get(owner)?.because ?? owner }),
    };
  });
  return {
    kinds, unknown: next.unknown, refused: next.refused,
    ...(current && { restartRequired: kinds.some(k => k.effectiveReason !== k.nextReason) }),
  };
}

export type ContextSettings = ReturnType<typeof view>;

export function contextSettings(home: string, current?: ContextState): ContextSettings {
  return view(readConfigDocument(home), current);
}

export function changeContext(home: string, id: string, enabled: boolean, current?: ContextState) {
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
