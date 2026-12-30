// 声明与绑定的进程级登记表；模块消费者随启用清单重算。
import type { ConsumerDeclaration, ContextDeclaration, ContextId, Injection, InjectionInput, InjectionPort, InjectionPredicate, Slot } from "./context-types.ts";
import { validateObject, type ObjectReader } from "./context-objects.ts";
import type { ModuleManifest } from "./manifest.ts";
import { onModuleSync } from "./sync.ts";

type RegisteredContext = { owner: string; declaration: ContextDeclaration };
type RegisteredConsumer = { owner: string; consumer: ConsumerDeclaration; module?: string };
type Binding<T> = { owner: string; inputName: string; value: T };
// 登记表容纳不同提供方的专有输入；读取时由提供方指定完整 payload 类型。
type StoredPort = { mode: "sync" | "async"; render: (input: never) => string | Promise<string> };
type ToolKinds = { read: Set<ContextId>; write: Set<ContextId> };

function emptyRegistry() {
  return {
    contexts: new Map<ContextId, RegisteredContext>(),
    readers: new Map<ContextId, { owner: string; port: ObjectReader }>(),
    consumers: new Map<string, RegisteredConsumer>(),
    moduleConsumers: new Map<string, RegisteredConsumer>(),
    consumerOrder: new Map<string, number>(),
    tools: new Map<string, ToolKinds>(),
    injections: new Map<string, Map<Slot, Binding<StoredPort>>>(),
    predicates: new Map<string, Map<Slot, Binding<InjectionPredicate<never>>>>(),
  };
}
let registry = emptyRegistry();

export function taskSkills() {
  return new Set(contextDeclarations().flatMap(({ declaration }) =>
    declaration.read.injections.flatMap(({ taskSkill }) => typeof taskSkill === "string" ? [taskSkill] : taskSkill?.map(s => s.name) ?? [])));
}
/** 种类或常驻消费者每登记一批加一，测试清空和恢复时也加；有效快照（context-state.ts）按它重算。 */
let version = 0;

onModuleSync(enabled => {
  const consumers = new Map<string, RegisteredConsumer>();
  for (const module of enabled) {
    for (const consumer of module.consumers ?? []) {
      if (registry.consumers.has(consumer.id) || consumers.has(consumer.id)) {
        throw new Error(`context 消费者 ${consumer.id} 登记了两次（提供方 ${module.id}）`);
      }
      consumers.set(consumer.id, { owner: module.id, consumer });
    }
  }
  registry.moduleConsumers = consumers;
});

/** owner 是模块 ID 或组装层指定的常驻提供方名。整批检查重复后再登记。 */
export function registerContext(owner: string, declarations: readonly ContextDeclaration[]): void {
  const ids = new Set<ContextId>();
  for (const declaration of declarations) {
    if (registry.contexts.has(declaration.id) || ids.has(declaration.id)) {
      throw new Error(`context 种类 ${declaration.id} 登记了两次（提供方 ${owner}）`);
    }
    ids.add(declaration.id);
  }
  version++;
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

export function registerConsumers(owner: string, consumers: readonly ConsumerDeclaration[], order = consumers): void {
  const ids = new Set<string>();
  for (const consumer of consumers) {
    if (registry.consumers.has(consumer.id) || registry.moduleConsumers.has(consumer.id) || ids.has(consumer.id)) {
      throw new Error(`context 消费者 ${consumer.id} 登记了两次（提供方 ${owner}）`);
    }
    ids.add(consumer.id);
  }
  version++;
  for (const { id } of order) registry.consumerOrder.set(id, registry.consumerOrder.size);
  for (const consumer of consumers) registry.consumers.set(consumer.id, { owner, consumer });
}

export const contextDeclarations = (): readonly RegisteredContext[] => [...registry.contexts.values()];
export const contextDeclaration = (id: ContextId): RegisteredContext | undefined => registry.contexts.get(id);
/** 平时只列启用的消费者。计算快照时传入全部模块，连同关掉的消费者一起按原登记顺序列出。 */
export function contextConsumers(modules?: readonly ModuleManifest[]): readonly RegisteredConsumer[] {
  const contributed = modules
    ? modules.flatMap(m => (m.consumers ?? []).map(consumer => ({ owner: m.id, consumer, module: m.id })))
    : registry.moduleConsumers.values();
  const order = registry.consumerOrder;
  return [...registry.consumers.values(), ...contributed].sort((a, b) =>
    (order.get(a.consumer.id) ?? order.size) - (order.get(b.consumer.id) ?? order.size));
}
/** 经 registerConsumers 登记的消费者，不含随启用集合重算的模块消费者。 */
export const registeredContextConsumers = (): readonly RegisteredConsumer[] => [...registry.consumers.values()];
/** 登记表里种类和常驻消费者的版本，变了说明有效快照要重算。 */
export const contextRegistryVersion = (): number => version;
/** 返回消费者声明中的 reads / writes，保留 required 标记及提供方。 */
export const contextConsumer = (id: string): RegisteredConsumer | undefined => registry.consumers.get(id) ?? registry.moduleConsumers.get(id);

/** 不传 access 时聚合读写种类；共用一个工具的多个种类各保留一次。 */
export function contextKindsForTool(tool: string, access?: "read" | "write"): readonly ContextId[] {
  const kinds = registry.tools.get(tool);
  if (!kinds) return [];
  return access ? [...kinds[access]] : [...new Set([...kinds.read, ...kinds.write])];
}

/** 所有提供方登记完后单独调用；登记顺序不要求依赖先出现。 */
export function validateContextRegistry(): void {
  const state = new Map<ContextId, "visiting" | "done">();
  const visit = (declaration: ContextDeclaration, path: readonly ContextId[]) => {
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
  // 子类链：父种类要已登记，沿 subsetOf 走不能回到自己。
  const parents = (declaration: ContextDeclaration) => (declaration.storage.subsetOf ?? []).map(entry => {
    const parent = registry.contexts.get(entry.kind);
    if (!parent) throw new Error(`context 种类 ${declaration.id} 的 subsetOf 指向的 ${entry.kind} 不存在`);
    return parent.declaration;
  });
  const subsets = new Map<ContextId, "visiting" | "done">();
  const climb = (declaration: ContextDeclaration, path: readonly ContextId[]) => {
    if (subsets.get(declaration.id) === "done") return;
    if (subsets.get(declaration.id) === "visiting") {
      throw new Error(`context 种类子类关系成环：${[...path, declaration.id].join(" → ")}`);
    }
    subsets.set(declaration.id, "visiting");
    for (const parent of parents(declaration)) climb(parent, [...path, declaration.id]);
    subsets.set(declaration.id, "done");
  };
  for (const { declaration } of registry.contexts.values()) {
    climb(declaration, []);
    if (declaration.object) validateObject(declaration.id, declaration.object, declaration.read.tools ?? [], id => !!registry.contexts.get(id)?.declaration.object);
  }
}

export function registerObjectReader(owner: string, kind: string, port: ObjectReader) {
  if (registry.readers.has(kind)) throw new Error(`context 种类 ${kind} 的对象读取绑定了两次（提供方 ${owner}）`);
  registry.readers.set(kind, { owner, port });
}
export const objectReader = (kind: string) => registry.readers.get(kind)?.port;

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

/** 全部声明和绑定加载完后校验一次；只检查登记，不调用 renderer 或 predicate。 */
export function sealContextBindings(): void {
  validateContextRegistry();
  for (const { owner, declaration: { id, object } } of registry.contexts.values()) {
    if (!object) continue;
    const binding = registry.readers.get(id);
    if (!binding || binding.owner !== owner || !binding.port.read)
      throw new Error(`context 种类 ${id} 缺少提供方 ${owner} 的对象读取实现`);
    if (object.history !== !!binding.port.history) throw new Error(`context 种类 ${id} 的历史读取声明和实现不一致`);
  }
  for (const [id, { owner }] of registry.readers)
    if (!registry.contexts.get(id)?.declaration.object) throw new Error(`context 种类 ${id} 未声明对象读取（提供方 ${owner}）`);
  const declarations: { kind: ContextId; injection: Injection }[] = [];
  for (const { declaration } of registry.contexts.values()) {
    for (const injection of declaration.read.injections) declarations.push({ kind: declaration.id, injection });
  }

  const byId = new Map<string, { kind: ContextId; injection: Injection }>();
  const predicateInputs = new Map<string, Map<Slot, { kind: ContextId; injectionId: string; inputName: string }>>();
  for (const entry of declarations) {
    const { kind, injection } = entry;
    const label = `context 种类 ${kind} 注入 ${injection.id}`;
    const previous = byId.get(injection.id);
    if (previous) {
      throw new Error(`${label} 槽 [${injection.slots.join(", ")}] 逻辑 ID 声明了两次（另一个种类 ${previous.kind}）`);
    }
    byId.set(injection.id, entry);
    if (!injection.slots.length) throw new Error(`${label} 槽 []：slots 不能为空`);
    const slots = new Set<Slot>();
    for (const slot of injection.slots) {
      if (slots.has(slot)) throw new Error(`${label} 槽 ${slot}：slots 重复`);
      slots.add(slot);
      if (!Object.hasOwn(injection.inputs, slot)) throw new Error(`${label} 槽 ${slot}：inputs 缺失`);
    }
    for (const slot of Object.keys(injection.inputs)) {
      if (!slots.has(slot as Slot)) throw new Error(`${label} 槽 ${slot}：inputs 超出声明槽`);
    }
    const predicateId = injection.condition?.predicate;
    if (predicateId !== undefined) {
      let inputs = predicateInputs.get(predicateId);
      if (!inputs) {
        inputs = new Map();
        predicateInputs.set(predicateId, inputs);
      }
      for (const slot of injection.slots) {
        const inputName = injection.inputs[slot]!;
        const shared = inputs.get(slot);
        if (shared && shared.inputName !== inputName) {
          throw new Error(`${label} 槽 ${slot}：共享 predicate ${predicateId} 的 inputName ${inputName} 与种类 ${shared.kind} 注入 ${shared.injectionId} 的 ${shared.inputName} 不一致`);
        }
        inputs.set(slot, { kind, injectionId: injection.id, inputName });
      }
    }
  }

  for (const { kind, injection } of declarations) {
    for (const slot of injection.slots) {
      const label = `context 种类 ${kind} 注入 ${injection.id} 槽 ${slot}`;
      const renderer = registry.injections.get(injection.id)?.get(slot);
      if (!renderer) throw new Error(`${label}：renderer 未绑定`);
      const inputName = injection.inputs[slot]!;
      if (renderer.inputName !== inputName) {
        throw new Error(`${label}：renderer inputName ${renderer.inputName} 与声明 ${inputName} 不一致`);
      }
      if ((slot === "environment" || slot === "cold") && renderer.value.mode === "async") {
        throw new Error(`${label}：必须同步，不能绑定 async renderer`);
      }
      const predicateId = injection.condition?.predicate;
      if (predicateId !== undefined) {
        const predicate = registry.predicates.get(predicateId)?.get(slot);
        if (!predicate) throw new Error(`${label}：predicate ${predicateId} 未绑定`);
        if (predicate.inputName !== inputName) {
          throw new Error(`${label}：predicate ${predicateId} inputName ${predicate.inputName} 与声明 ${inputName} 不一致`);
        }
      }
    }
  }
  for (const [id, bindings] of registry.injections) {
    const entry = byId.get(id);
    for (const [slot, binding] of bindings) {
      if (!entry || !entry.injection.slots.includes(slot)) {
        throw new Error(`context 种类 ${entry?.kind ?? `未声明（提供方 ${binding.owner}）`} 注入 ${id} 槽 ${slot}：renderer 未声明（孤儿绑定）`);
      }
    }
  }
}

/** 测试清空全部登记；返回恢复口，放在测试的 finally / afterEach 中调用。 */
export function clearContextRegistryForTests(): () => void {
  const previous = registry;
  registry = emptyRegistry();
  version++;
  return () => { registry = previous; version++; };
}
