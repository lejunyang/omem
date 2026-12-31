// 常驻声明只在这里登记；提供方文件只引入类型，不加载取数或渲染实现。
import { registerContext, registerConsumers } from "../kernel/modules/context-registry.ts";
import { registerContextClasses } from "../kernel/modules/context-classes.ts";
import { contextDeclarations as sources } from "../context/sources/context.ts";
import { contextDeclarations as wiki } from "../context/wiki/context.ts";
import { contextDeclarations as memory } from "../context/memory/context.ts";
import { contextDeclarations as metrics } from "../context/metrics/context.ts";
import { contextDeclarations as search } from "../context/search/context.ts";
import { contextDeclarations as items } from "../context/items/context.ts";
import { contextDeclarations as topics } from "../context/topics/context.ts";
import { contextDeclarations as work } from "../context/work/context.ts";
import { contextDeclarations as skills } from "../context/skills/context.ts";
import { contextDeclarations as profiles } from "../context/profiles/context.ts";
import { contextDeclarations as agents } from "../kernel/agent/prompt/context.ts";
import { contextDeclarations as answers } from "../kernel/agent/answer/context.ts";
import { contextDeclarations as asks } from "../kernel/asks/context.ts";
import { contextDeclarations as intake } from "../loops/intake/context.ts";
import { contextDeclarations as coding } from "../loops/coding/context.ts";
import { contextDeclarations as flows } from "../loops/flows/context/declarations.ts";
import { contextClasses as sourcesClasses } from "../context/sources/classes.ts";
import { contextClasses as metricsClasses } from "../context/metrics/classes.ts";
import { contextClasses as itemsClasses } from "../context/items/classes.ts";
import { contextClasses as workClasses } from "../context/work/classes.ts";
import { contextClasses as intakeClasses } from "../loops/intake/classes.ts";
import { consumers as metricConsumers } from "../context/metrics/consumers.ts";
import { consumers as sourcesConsumers } from "../context/sources/consumers.ts";
import { consumers as wikiConsumers } from "../context/wiki/consumers.ts";
import { consumers as memoryConsumers } from "../context/memory/consumers.ts";
import { consumers as searchConsumers } from "../context/search/consumers.ts";
import { consumers as workConsumers } from "../context/work/consumers.ts";
import { consumers as chatConsumers } from "../loops/chat/consumers.ts";
import { consumers as intakeConsumers, coreConsumerIds as intakeCore } from "../loops/intake/consumers.ts";
import { flowsModule } from "../loops/flows/module.ts";
import { consumers as flowsConsumers } from "../loops/flows/context/consumers.ts";
import { consumers as rulesConsumers, coreConsumerIds as rulesCore } from "../loops/rules/consumers.ts";
import { superviseModule } from "../loops/supervise/module.ts";
import { consumers as superviseConsumers } from "../loops/supervise/consumers.ts";
import { consumers as improveConsumers } from "../loops/improve/consumers.ts";
import { memoryModule } from "../context/memory/module.ts";
import { improveModule } from "../loops/improve/module.ts";
import { workModule } from "../context/work/module.ts";
import { wikiModule } from "../context/wiki/module.ts";
import type { ConsumerDeclaration, ContextDeclaration } from "../kernel/modules/context-types.ts";

const coreContexts: readonly { owner: string; declarations: readonly ContextDeclaration[] }[] = [
  { owner: "sources", declarations: sources },
  { owner: "wiki", declarations: wiki },
  { owner: "memory", declarations: memory },
  { owner: "sources", declarations: metrics.filter(declaration => declaration.id === "definitions") },
  { owner: "metrics", declarations: metrics.filter(declaration => declaration.id === "metrics") },
  { owner: "search", declarations: search },
  { owner: "items", declarations: items.filter(declaration => declaration.id === "items") },
  // 工作线由 lines 模块提供（src/context/items/lines/module.ts）：它关掉时只关这一种，事项照常。
  { owner: "lines", declarations: items.filter(declaration => declaration.id === "lines") },
  // 需求不随事项模块关：树、工具和接口留在核心（N10c 再定），照口径的做法以核心提供方登记。
  { owner: "requirements", declarations: items.filter(declaration => declaration.id === "requirements") },
  { owner: "work", declarations: work },
  { owner: "skills", declarations: skills },
  { owner: "profiles", declarations: profiles },
  { owner: "agents", declarations: agents },
  { owner: "answers", declarations: answers },
  { owner: "asks", declarations: asks },
  { owner: "intake", declarations: intake },
  { owner: "coding", declarations: coding },
  { owner: "flows", declarations: flows },
  { owner: "topics", declarations: topics },
];

// 原来整组常驻的消费者拆给模块后，order 保留这组的声明顺序。
const coreConsumers: readonly { owner: string; consumers: readonly ConsumerDeclaration[]; order?: readonly ConsumerDeclaration[] }[] = [
  { owner: "sources", consumers: sourcesConsumers },
  { owner: "sources", consumers: metricConsumers.filter(c => c.id === "definitions.inspect") },
  // Wiki 自己的运行由 wiki 模块的清单提供，这里只留存量整理（digest）和目录同步（sync）。
  { owner: "wiki", consumers: wikiConsumers.filter(c => !wikiModule.consumers?.includes(c)) },
  // 材料标注复核（note-review）留在核心，其余记忆消费者由 memory 模块清单提供。
  { owner: "memory", consumers: memoryConsumers.filter(c => !memoryModule.consumers?.includes(c)) },
  { owner: "search", consumers: searchConsumers },
  // 事项的消费者都由模块清单提供：收尾、临期预查、清点和外部同步归 items，工作线（items.lines）归 lines。
  { owner: "work", consumers: workConsumers.filter(c => !workModule.consumers?.includes(c)) },
  { owner: "chat", consumers: chatConsumers },
  { owner: "intake", consumers: intakeConsumers.filter(c => intakeCore.includes(c.id)), order: intakeConsumers },
  { owner: "flows", consumers: flowsConsumers.filter(c => !flowsModule.consumers?.includes(c)) },
  { owner: "rules", consumers: rulesConsumers.filter(c => rulesCore.includes(c.id)), order: rulesConsumers },
  { owner: "supervise", consumers: superviseConsumers.filter(c => !superviseModule.consumers?.includes(c)) },
  // 评测和夜间复盘的消费者由 improve 模块的清单提供，这里只留 coach、回扫回答、AI 规则草稿和助手改动的撤回。
  { owner: "improve", consumers: improveConsumers.filter(c => !improveModule.consumers?.includes(c)) },
];

// 共用表的子类端口（src/kernel/modules/context-classes.ts）：提供方和上面登记种类时相同，种类关着也登记，好认出已有的记录。
const coreClasses = [
  { owner: "sources", classes: sourcesClasses },
  { owner: "sources", classes: metricsClasses },
  { owner: "lines", classes: itemsClasses },
  { owner: "work", classes: workClasses },
  { owner: "intake", classes: intakeClasses },
];

for (const { owner, declarations } of coreContexts) registerContext(owner, declarations);
for (const { owner, classes } of coreClasses) registerContextClasses(owner, classes);
for (const { owner, consumers, order } of coreConsumers) registerConsumers(owner, consumers, order);
