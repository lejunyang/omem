// 种类开关的有效快照（docs/v2/restructure/context.md §2.4）。打开数据目录时 host.ts syncModules 算完模块，
// 在各表重算之前定下这一份；之后的查询都读它。声明和消费者只读 context-list 已经登记进登记表的，
// 这里不再登记清单的 context / consumers。登记表在同步之后又变了（测试清空、后登记），按它的版本重算。
import { z } from "zod";
import { contextDeclarations, contextRegistryVersion, registeredContextConsumers } from "./context-registry.ts";
import type { ConsumerDeclaration, ContextDeclaration, ContextId } from "./context-types.ts";
import type { ModuleManifest } from "./manifest.ts";

/** 设置里的 `context`：本实例关掉的种类。启动时读，改了要重启；由 R2 接进配置。 */
export const contextSchema = z.object({ disabled: z.array(z.string().min(1).max(40)).max(100).default(() => []) }).default(() => ({ disabled: [] }));

export type ContextOffReason = "module" | "config" | `requires ${ContextId}`;
export type ContextRefusedReason = "config" | `requires ${ContextId}`;
export type ConsumerStopReason = "module" | `reads ${ContextId}` | `writes ${ContextId}`;

export type ContextState = {
  /** 关着的种类，按登记顺序；module：提供它的模块关着；config：context.disabled；requires X：必需的 X 关着。 */
  off: readonly { id: ContextId; owner: string; reason: ContextOffReason }[];
  /** context.disabled 里没声明的 id，忽略。 */
  unknown: readonly string[];
  /** 不可关的种类：被 context.disabled 点名，或被必需的种类牵连，都不关。 */
  refused: readonly { id: ContextId; reason: ContextRefusedReason }[];
  /** 停掉的消费者：所在模块关着，或必需的读写目标关着。 */
  stopped: readonly { id: string; owner: string; reasons: readonly ConsumerStopReason[] }[];
  /** 照常运行、但少了可选读写目标的消费者。 */
  reduced: readonly { id: string; owner: string; reads: readonly ContextId[]; writes: readonly ContextId[] }[];
  /** 映射到的种类全部关着的工具。只算不撤。 */
  toolsOff: readonly string[];
};

export type ContextStateInput = {
  contexts: readonly { owner: string; declaration: ContextDeclaration }[];
  /** 全部内置模块的 id 和其中关着的。 */
  modules: readonly string[];
  modulesOff: ReadonlySet<string>;
  /** context.disabled */
  disabled: readonly string[];
  /** 登记表里的消费者，和模块清单里的；后者带 module。 */
  consumers: readonly { owner: string; consumer: ConsumerDeclaration; module?: string }[];
};

/** 纯函数：从声明、模块开关和 context.disabled 算出有效快照。 */
export function resolveContextState(input: ContextStateInput): ContextState {
  const byId = new Map(input.contexts.map(c => [c.declaration.id, c]));
  const moduleIds = new Set(input.modules);
  const off = new Map<ContextId, ContextOffReason>();
  const refused: { id: ContextId; reason: ContextRefusedReason }[] = [];
  const refusedKeys = new Set<string>();
  const refuse = (id: ContextId, reason: ContextRefusedReason) => {
    if (refusedKeys.has(`${id} ${reason}`)) return;
    refusedKeys.add(`${id} ${reason}`);
    refused.push({ id, reason });
  };

  // 提供方：登记的 owner 恰好是关着的内置模块，它登记的种类都关。
  for (const { owner, declaration } of input.contexts) {
    if (moduleIds.has(owner) && input.modulesOff.has(owner)) off.set(declaration.id, "module");
  }
  const unknown: string[] = [];
  for (const id of new Set(input.disabled)) {
    const entry = byId.get(id);
    if (!entry) unknown.push(id);
    else if (off.has(id)) continue;
    else if (!entry.declaration.switchable) refuse(id, "config");
    else off.set(id, "config");
  }
  // requires 传到稳定；subsetOf 只是共用表的分类参考，不传。
  for (let changed = true; changed;) {
    changed = false;
    for (const { declaration } of input.contexts) {
      if (off.has(declaration.id)) continue;
      for (const need of declaration.requires ?? []) {
        if (!off.has(need)) continue;
        if (declaration.switchable) {
          off.set(declaration.id, `requires ${need}`);
          changed = true;
          break;
        }
        refuse(declaration.id, `requires ${need}`);
      }
    }
  }

  const stopped: ContextState["stopped"][number][] = [];
  const reduced: ContextState["reduced"][number][] = [];
  for (const { owner, consumer, module } of input.consumers) {
    if (module !== undefined && input.modulesOff.has(module)) {
      stopped.push({ id: consumer.id, owner, reasons: ["module"] });
      continue;
    }
    const reasons: ConsumerStopReason[] = [
      ...consumer.reads.filter(r => r.required && off.has(r.kind)).map(r => `reads ${r.kind}` as const),
      ...consumer.writes.filter(w => w.required && off.has(w.kind)).map(w => `writes ${w.kind}` as const),
    ];
    if (reasons.length) {
      stopped.push({ id: consumer.id, owner, reasons });
      continue;
    }
    const reads = consumer.reads.filter(r => off.has(r.kind)).map(r => r.kind);
    const writes = consumer.writes.filter(w => off.has(w.kind)).map(w => w.kind);
    if (reads.length || writes.length) reduced.push({ id: consumer.id, owner, reads, writes });
  }

  const toolKinds = new Map<string, ContextId[]>();
  for (const { declaration } of input.contexts) {
    for (const tool of [...declaration.read.tools ?? [], ...declaration.write.tools]) {
      const kinds = toolKinds.get(tool) ?? [];
      kinds.push(declaration.id);
      toolKinds.set(tool, kinds);
    }
  }
  const toolsOff = [...toolKinds].filter(([, kinds]) => kinds.every(k => off.has(k))).map(([tool]) => tool);

  return {
    off: input.contexts.filter(c => off.has(c.declaration.id)).map(c => ({ id: c.declaration.id, owner: c.owner, reason: off.get(c.declaration.id)! })),
    unknown, refused, stopped, reduced, toolsOff,
  };
}

type Settled = { modules: readonly ModuleManifest[]; off: ReadonlySet<string>; disabled: readonly string[] };
type Snapshot = { version: number; state: ContextState; off: ReadonlySet<ContextId>; stopped: ReadonlySet<string>; injections: ReadonlyMap<string, ContextId> };

let settled: Settled = { modules: [], off: new Set(), disabled: [] };
let snapshot: Snapshot | null = null;

function compute(): Snapshot {
  const version = contextRegistryVersion();
  const contexts = contextDeclarations();
  const consumers = [
    ...registeredContextConsumers(),
    ...settled.modules.flatMap(m => (m.consumers ?? []).map(consumer => ({ owner: m.id, consumer, module: m.id }))),
  ];
  const state = resolveContextState({ contexts, modules: settled.modules.map(m => m.id), modulesOff: settled.off, disabled: settled.disabled, consumers });
  const injections = new Map<string, ContextId>();
  for (const { declaration } of contexts) {
    for (const injection of declaration.read.injections) injections.set(injection.id, declaration.id);
  }
  return {
    version, state, injections,
    off: new Set(state.off.map(o => o.id)),
    stopped: new Set(state.stopped.map(s => s.id)),
  };
}

const current = (): Snapshot => {
  if (!snapshot || snapshot.version !== contextRegistryVersion()) snapshot = compute();
  return snapshot;
};

/** host.ts syncModules 的调用：模块算完、各表重算之前，定下这一次的快照。 */
export function settleContextState(input: { modules: readonly ModuleManifest[]; off: Iterable<string>; disabled: readonly string[] }): ContextState {
  settled = { modules: input.modules, off: new Set(input.off), disabled: [...input.disabled] };
  snapshot = compute();
  return snapshot.state;
}

/** 种类有没有生效；没声明的种类算生效。 */
export const contextActive = (kind: ContextId): boolean => !current().off.has(kind);
/** 消费者有没有在跑：所在模块关着或必需的读写目标关着时为 false；不认识的 id 算在跑。 */
export const consumerActive = (id: string): boolean => !current().stopped.has(id);
/** 声明这段注入的种类有没有生效；没声明的注入算生效（injected() 对它本来就返回空段）。 */
export function injectionActive(id: string): boolean {
  const kind = current().injections.get(id);
  return kind === undefined || contextActive(kind);
}
/** 这一次的完整快照：给启动日志和种类接口用。 */
export const contextState = (): ContextState => current().state;
