// 常驻声明只在这里登记；提供方文件只引入类型，不加载取数或渲染实现。
import { registerContext, registerConsumers } from "../kernel/modules/context-registry.ts";
import { contextDeclarations as sources } from "../context/sources/context.ts";
import { contextDeclarations as wiki } from "../context/wiki/context.ts";
import { contextDeclarations as memory } from "../context/memory/context.ts";
import { contextDeclarations as metrics } from "../context/metrics/context.ts";
import { contextDeclarations as search } from "../context/search/context.ts";
import { contextDeclarations as items } from "../context/items/context.ts";
import { contextDeclarations as work } from "../context/work/context.ts";
import { contextDeclarations as skills } from "../context/skills/context.ts";
import { contextDeclarations as profiles } from "../context/profiles/context.ts";
import { contextDeclarations as agents } from "../kernel/agent/prompt/context.ts";
import { contextDeclarations as asks } from "../kernel/asks/context.ts";
import { contextDeclarations as intake } from "../loops/intake/context.ts";
import { contextDeclarations as coding } from "../loops/coding/context.ts";
import { contextDeclarations as flows } from "../loops/flows/context/declarations.ts";
import { consumers as sourcesConsumers } from "../context/sources/consumers.ts";
import { consumers as wikiConsumers } from "../context/wiki/consumers.ts";
import { consumers as memoryConsumers } from "../context/memory/consumers.ts";
import { consumers as metricsConsumers } from "../context/metrics/consumers.ts";
import { consumers as searchConsumers } from "../context/search/consumers.ts";
import { consumers as itemsConsumers } from "../context/items/consumers.ts";
import { consumers as workConsumers } from "../context/work/consumers.ts";
import { consumers as skillsConsumers } from "../context/skills/consumers.ts";
import { consumers as profilesConsumers } from "../context/profiles/consumers.ts";
import { consumers as chatConsumers } from "../loops/chat/consumers.ts";
import { consumers as intakeConsumers } from "../loops/intake/consumers.ts";
import { consumers as codingConsumers } from "../loops/coding/consumers.ts";
import { consumers as flowsConsumers } from "../loops/flows/context/consumers.ts";
import { consumers as rulesConsumers } from "../loops/rules/consumers.ts";
import { consumers as situationsConsumers } from "../loops/situations/consumers.ts";
import { consumers as mentionsConsumers } from "../loops/mentions/consumers.ts";
import { consumers as superviseConsumers } from "../loops/supervise/consumers.ts";
import { consumers as studiesConsumers } from "../loops/studies/consumers.ts";
import { consumers as designsConsumers } from "../loops/designs/consumers.ts";
import { consumers as learnConsumers } from "../loops/learn/consumers.ts";
import { consumers as insightsConsumers } from "../loops/insights/consumers.ts";
import { consumers as improveConsumers } from "../loops/improve/consumers.ts";
import type { ConsumerDeclaration, ContextDeclaration } from "../kernel/modules/context-types.ts";

const coreContexts: readonly { owner: string; declarations: readonly ContextDeclaration[] }[] = [
  { owner: "sources", declarations: sources },
  { owner: "wiki", declarations: wiki },
  { owner: "memory", declarations: memory },
  { owner: "metrics", declarations: metrics },
  { owner: "search", declarations: search },
  { owner: "items", declarations: items },
  { owner: "work", declarations: work },
  { owner: "skills", declarations: skills },
  { owner: "profiles", declarations: profiles },
  { owner: "agents", declarations: agents },
  { owner: "asks", declarations: asks },
  { owner: "intake", declarations: intake },
  { owner: "coding", declarations: coding },
  { owner: "flows", declarations: flows },
];

// 设计和 Mock 不进常驻清单，由模块清单的 consumers 字段提供。
const coreConsumers: readonly { owner: string; consumers: readonly ConsumerDeclaration[] }[] = [
  { owner: "sources", consumers: sourcesConsumers },
  { owner: "wiki", consumers: wikiConsumers },
  { owner: "memory", consumers: memoryConsumers },
  { owner: "metrics", consumers: metricsConsumers },
  { owner: "search", consumers: searchConsumers },
  { owner: "items", consumers: itemsConsumers },
  { owner: "work", consumers: workConsumers },
  { owner: "skills", consumers: skillsConsumers },
  { owner: "profiles", consumers: profilesConsumers },
  { owner: "chat", consumers: chatConsumers },
  { owner: "intake", consumers: intakeConsumers },
  { owner: "coding", consumers: codingConsumers },
  { owner: "flows", consumers: flowsConsumers },
  { owner: "rules", consumers: rulesConsumers },
  { owner: "situations", consumers: situationsConsumers },
  { owner: "mentions", consumers: mentionsConsumers },
  { owner: "supervise", consumers: superviseConsumers },
  { owner: "studies", consumers: studiesConsumers },
  { owner: "designs", consumers: designsConsumers },
  { owner: "learn", consumers: learnConsumers },
  { owner: "insights", consumers: insightsConsumers },
  { owner: "improve", consumers: improveConsumers },
];

for (const { owner, declarations } of coreContexts) registerContext(owner, declarations);
for (const { owner, consumers } of coreConsumers) registerConsumers(owner, consumers);
