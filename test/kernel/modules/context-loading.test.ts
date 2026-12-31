import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { moduleList } from "../../../src/app/module-list.ts";
import {
  contextConsumer, contextConsumers, contextDeclarations, contextInjection, contextPredicate,
  sealContextBindings, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";
import type { Slot } from "../../../src/kernel/modules/context-types.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp } from "../../helpers.ts";

// docs/v2/restructure/context.md §2.2 的首批逐槽清单；后续迁移不进入本批。
const firstBindings: readonly (readonly [string, Slot, string])[] = [
  ["memory.lessons", "environment", "LessonsInput"],
  ["memory.passive", "task", "PassiveTaskInput"],
  ["memory.passive", "turn", "PassiveTurnInput"],
  ["people.context", "task", "PeopleContextTaskInput"],
  ["people.context", "cold", "PeopleContextColdInput"],
  ["metrics.focus", "turn", "MetricsFocusTurnInput"],
  ["work.summary", "cold", "WorkSummaryColdInput"],
  ["work.summary", "turn", "WorkSummaryTurnInput"],
  // 空间 Wiki 的收录提纲目录，不在首批里。
  ["pages.outline", "environment", "WikiOutlineEnvironmentInput"],
  ["items.focus", "turn", "ItemsFocusTurnInput"],
  ["items.ingest", "task", "IngestItemsTaskInput"],
  ["skills.mounted", "environment", "SkillsMountedEnvironmentInput"],
  ["skills.index", "environment", "SkillsIndexEnvironmentInput"],
  ["skills.personal", "environment", "SkillsPersonalEnvironmentInput"],
  ["skills.suggest", "task", "SkillsSuggestTaskInput"],
  ["skills.suggest", "turn", "SkillsSuggestTurnInput"],
  ["agents.index", "environment", "AgentsIndexEnvironmentInput"],
  // 技能种类关着时角色或档案自己点名的技能（N8b），不在首批里。
  ["agents.skills", "environment", "AgentsSkillsEnvironmentInput"],
  // 回答方式：消息模板在环境里，给谁看在任务后面或这一轮前面。
  ["answers.template", "environment", "AnswerTemplateEnvironmentInput"],
  ["answers.audience", "task", "AnswerAudienceTaskInput"], ["answers.audience", "turn", "AnswerAudienceTurnInput"],
  ["cases.focus", "turn", "CasesFocusTurnInput"],
  // 对话前列出可能用得上的材料和页面，不在首批里。
  ["search.opening", "task", "OpeningTaskInput"], ["search.opening", "turn", "OpeningTurnInput"],
  ["cases.near", "task", "CasesNearTaskInput"], ["cases.near", "turn", "CasesNearTurnInput"],
  ["cases.playbook", "task", "CasesPlaybookTaskInput"], ["cases.playbook", "turn", "CasesPlaybookTurnInput"],
  // 仓库经验的 task 注入（N14c）。
  ["repo.lessons", "task", "RepoLessonsTaskInput"],
];
const kinds = [
  "sources", "chats", "pages", "definitions", "people", "memory", "metrics", "search",
  "items", "lines", "work", "asks", "flows", "requirements", "skills", "agents", "cases", "repo-lessons", "answers", "topics",
];

function native(code: string): string {
  return execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8", windowsHide: true, timeout: 30000,
  }).trim();
}

afterEach(() => { syncModules({}); });

describe("context 正式装载", () => {
  it.each(["context-list", "context-code"])("%s 可作为独立原生入口加载", entry => {
    expect(native(`await import('./src/app/${entry}.ts'); console.log('loaded');`)).toBe("loaded");
  });

  it("独立进程按 registry、module-list、module-code 的顺序加载并 seal", () => {
    expect(native(`
      const registry = await import('./src/kernel/modules/context-registry.ts');
      await import('./src/app/module-list.ts');
      if (registry.contextDeclarations().length) throw new Error('模块清单提前装载了 context');
      await import('./src/app/module-code.ts');
      registry.validateContextRegistry();
      registry.sealContextBindings();
      if (registry.contextDeclarations().length !== ${kinds.length}) throw new Error('缺少常驻声明');
      console.log('loaded');
    `)).toBe("loaded");
  });

  it("测试 App 经正式入口装载二十种声明及首批全部 renderer 和 predicate", async () => {
    const app = await testApp();
    try {
      expect(contextDeclarations().map(entry => entry.declaration.id).sort()).toEqual([...kinds].sort());
      expect(validateContextRegistry).not.toThrow();
      expect(sealContextBindings).not.toThrow();
      const declared = contextDeclarations().flatMap(({ declaration }) => declaration.read.injections.flatMap(injection =>
        injection.slots.map(slot => [injection.id, slot, injection.inputs[slot]])));
      expect(declared.sort()).toEqual(firstBindings.map(binding => [...binding]).sort());
      for (const { declaration } of contextDeclarations()) for (const injection of declaration.read.injections) {
        for (const slot of injection.slots) {
          const binding = contextInjection(injection.id, slot);
          expect(binding?.inputName).toBe(injection.inputs[slot]);
          expect(binding?.value.render).toBeTypeOf("function");
          if (slot === "environment" || slot === "cold") expect(binding?.value.mode).toBe("sync");
          if (injection.condition?.predicate) {
            const predicate = contextPredicate(injection.condition.predicate, slot);
            expect(predicate?.inputName).toBe(injection.inputs[slot]);
            expect(predicate?.value).toBeTypeOf("function");
          }
        }
      }
      expect(contextConsumer("chat.assistant")).toBeDefined();
    } finally { app.db.close(); }
  });

  it.each(["uidesign", "mocks"])("测试 App 装载 %s 的消费者各一次", async id => {
    const app = await testApp();
    try {
      const consumers = moduleList.find(module => module.id === id)!.consumers!;
      expect(consumers.length).toBeGreaterThan(0);
      for (const consumer of consumers) {
        expect(contextConsumers().filter(entry => entry.consumer.id === consumer.id)).toEqual([{ owner: id, consumer }]);
      }
    } finally { app.db.close(); }
  });

  it("重复导入和 syncModules 不增加登记，保持 renderer 和 predicate 的同一绑定", async () => {
    const app = await testApp();
    try {
      const declarations = contextDeclarations();
      const consumers = contextConsumers();
      const renderers = firstBindings.map(([id, slot]) => contextInjection(id, slot));
      const predicates = contextDeclarations().flatMap(({ declaration }) => declaration.read.injections.flatMap(injection =>
        injection.condition?.predicate ? injection.slots.map(slot => contextPredicate(injection.condition!.predicate!, slot)) : []));
      for (let i = 0; i < 2; i++) {
        await import("../../../src/app/context-list.ts");
        await import("../../../src/app/context-code.ts");
        await import("../../../src/app/module-code.ts");
        syncModules(app.config);
        expect(contextDeclarations()).toEqual(declarations);
        expect(contextConsumers()).toEqual(consumers);
        firstBindings.forEach(([id, slot], index) => { expect(contextInjection(id, slot)).toBe(renderers[index]); });
        const currentPredicates = contextDeclarations().flatMap(({ declaration }) => declaration.read.injections.flatMap(injection =>
          injection.condition?.predicate ? injection.slots.map(slot => contextPredicate(injection.condition!.predicate!, slot)) : []));
        currentPredicates.forEach((predicate, index) => { expect(predicate).toBe(predicates[index]); });
        expect(sealContextBindings).not.toThrow();
      }
    } finally { app.db.close(); }
  });

  it.each(["uidesign", "mocks"])("关闭 %s 只移除其消费者，重开恢复且常驻声明和绑定保留", async id => {
    const app = await testApp();
    try {
      const declarations = contextDeclarations();
      const consumers = contextConsumers();
      const own = moduleList.find(module => module.id === id)!.consumers!;
      const ownIds = new Set(own.map(consumer => consumer.id));
      const renderers = firstBindings.map(([injection, slot]) => contextInjection(injection, slot));
      for (let i = 0; i < 2; i++) {
        syncModules({ modules: { disabled: [id] } });
        expect(contextConsumers()).toEqual(consumers.filter(entry => !ownIds.has(entry.consumer.id)));
        for (const consumer of own) expect(contextConsumer(consumer.id)).toBeUndefined();
        expect(contextDeclarations()).toEqual(declarations);
        firstBindings.forEach(([injection, slot], index) => { expect(contextInjection(injection, slot)).toBe(renderers[index]); });
        expect(sealContextBindings).not.toThrow();
        syncModules({});
        expect(contextConsumers()).toEqual(consumers);
        for (const consumer of own) expect(contextConsumer(consumer.id)).toEqual({ owner: id, consumer });
      }
    } finally { app.db.close(); }
  });
});
