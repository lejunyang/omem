// 声明与绑定的进程级登记表。本期没有启动读取方，只导入类型。
import type { ConsumerDeclaration, ContextDeclaration, ContextId, Injection, LegacyInjection, InjectionInput, InjectionPort, InjectionPredicate, Slot } from "./context-types.ts";

type RegisteredContext = { owner: string; declaration: ContextDeclaration<Injection | LegacyInjection> };
type RegisteredConsumer = { owner: string; consumer: ConsumerDeclaration };
type Binding<T> = { owner: string; inputName: string; value: T };
// 登记表容纳不同提供方的专有输入；读取时由提供方指定完整 payload 类型。
type StoredPort = { mode: "sync" | "async"; render: (input: never) => string | Promise<string> };
type ToolKinds = { read: Set<ContextId>; write: Set<ContextId> };

function emptyRegistry() {
  return {
    contexts: new Map<ContextId, RegisteredContext>(),
    consumers: new Map<string, RegisteredConsumer>(),
    tools: new Map<string, ToolKinds>(),
    injections: new Map<string, Map<Slot, Binding<StoredPort>>>(),
    predicates: new Map<string, Map<Slot, Binding<InjectionPredicate<never>>>>(),
  };
}
let registry = emptyRegistry();

/** owner 是模块 ID 或组装层指定的常驻提供方名。整批检查重复后再登记。 */
export function registerContext(owner: string, declarations: readonly ContextDeclaration<Injection | LegacyInjection>[]): void {
  const ids = new Set<ContextId>();
  for (const declaration of declarations) {
    if (registry.contexts.has(declaration.id) || ids.has(declaration.id)) {
      throw new Error(`context 种类 ${declaration.id} 登记了两次（提供方 ${owner}）`);
    }
    ids.add(declaration.id);
  }
  for (const declaration of declarations) {
    registry.contexts.set(declaration.id, { owner, declaration });
    for (const access of ["read", "write"] as const) {
      for (const tool of declaration[access].tools ?? []) {
        let kinds = registry.tools.get(tool);
        if (!kinds) {
          kinds = { read: new Set(), write: new Set() };
          registry.tools.set(tool, kinds);
        }
        kinds[access].add(declaration.id);
      }
    }
  }
}

export function registerConsumers(owner: string, consumers: readonly ConsumerDeclaration[]): void {
  const ids = new Set<string>();
  for (const consumer of consumers) {
    if (registry.consumers.has(consumer.id) || ids.has(consumer.id)) {
      throw new Error(`context 消费者 ${consumer.id} 登记了两次（提供方 ${owner}）`);
    }
    ids.add(consumer.id);
  }
  for (const consumer of consumers) registry.consumers.set(consumer.id, { owner, consumer });
}

export const contextDeclarations = (): readonly RegisteredContext[] => [...registry.contexts.values()];
export const contextDeclaration = (id: ContextId): RegisteredContext | undefined => registry.contexts.get(id);
export const contextConsumers = (): readonly RegisteredConsumer[] => [...registry.consumers.values()];
/** 返回消费者声明中的 reads / writes，保留 required 标记及提供方。 */
export const contextConsumer = (id: string): RegisteredConsumer | undefined => registry.consumers.get(id);

/** 不传 access 时聚合读写种类；共用一个工具的多个种类各保留一次。 */
export function contextKindsForTool(tool: string, access?: "read" | "write"): readonly ContextId[] {
  const kinds = registry.tools.get(tool);
  if (!kinds) return [];
  return access ? [...kinds[access]] : [...new Set([...kinds.read, ...kinds.write])];
}

/** 所有提供方登记完后单独调用；登记顺序不要求依赖先出现。 */
export function validateContextRegistry(): void {
  const state = new Map<ContextId, "visiting" | "done">();
  const visit = (declaration: ContextDeclaration<Injection | LegacyInjection>, path: readonly ContextId[]) => {
    if (state.get(declaration.id) === "done") return;
    if (state.get(declaration.id) === "visiting") {
      throw new Error(`context 种类依赖成环：${[...path, declaration.id].join(" → ")}`);
    }
    state.set(declaration.id, "visiting");
    for (const id of declaration.requires ?? []) {
      const dependency = registry.contexts.get(id);
      if (!dependency) throw new Error(`context 种类 ${declaration.id} 依赖的 ${id} 不存在`);
      visit(dependency.declaration, [...path, declaration.id]);
    }
    state.set(declaration.id, "done");
  };
  for (const { declaration } of registry.contexts.values()) visit(declaration, []);
}

function registerBinding<T>(table: Map<string, Map<Slot, Binding<T>>>, label: string,
  owner: string, id: string, slot: Slot, inputName: string, value: T): void {
  let slots = table.get(id);
  if (slots?.has(slot)) throw new Error(`context ${label} ${id} 槽 ${slot} 绑定了两次（提供方 ${owner}）`);
  if (!slots) {
    slots = new Map();
    table.set(id, slots);
  }
  slots.set(slot, { owner, inputName, value });
}

/** 每个声明槽单独绑定，专有输入由提供方定义。 */
export function registerContextInjection<S extends Slot, I extends InjectionInput<S>>(
  owner: string, injectionId: string, slot: S, inputName: string, port: InjectionPort<I>,
): void {
  if ((slot === "environment" || slot === "cold") && port.mode === "async") {
    throw new Error(`context 注入端口 ${injectionId} 槽 ${slot} 必须同步，不能绑定 async 端口`);
  }
  registerBinding(registry.injections, "注入端口", owner, injectionId, slot, inputName, port);
}

export function registerContextPredicate<S extends Slot, I extends InjectionInput<S>>(
  owner: string, predicateId: string, slot: S, inputName: string, predicate: InjectionPredicate<I>,
): void {
  registerBinding(registry.predicates, "predicate", owner, predicateId, slot, inputName, predicate);
}

export function contextInjection<S extends Slot, I extends InjectionInput<S> = InjectionInput<S>>(
  id: string, slot: S,
): Binding<InjectionPort<I>> | undefined {
  return registry.injections.get(id)?.get(slot) as Binding<InjectionPort<I>> | undefined;
}

export function contextPredicate<S extends Slot, I extends InjectionInput<S> = InjectionInput<S>>(
  id: string, slot: S,
): Binding<InjectionPredicate<I>> | undefined {
  return registry.predicates.get(id)?.get(slot) as Binding<InjectionPredicate<I>> | undefined;
}

/** 测试清空全部登记；返回恢复口，放在测试的 finally / afterEach 中调用。 */
export function clearContextRegistryForTests(): () => void {
  const previous = registry;
  registry = emptyRegistry();
  return () => { registry = previous; };
}
