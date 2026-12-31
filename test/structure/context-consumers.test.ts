import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import "../../src/app/context-list.ts";
import { moduleList } from "../../src/app/module-list.ts";
import { roleGroups, roleNames } from "../../src/kernel/agent/role-catalog.ts";
import { runKinds } from "../../src/kernel/agent/run/run-kinds.ts";
import { clearContextRegistryForTests, contextConsumer, contextConsumers, registeredContextConsumers, registerConsumers, registerContext, validateContextRegistry } from "../../src/kernel/modules/context-registry.ts";
import { consumerActive } from "../../src/kernel/modules/context-state.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import type { ConsumerDeclaration, ContextDeclaration } from "../../src/kernel/modules/context-types.ts";

const loops = ["chat", "intake", "coding", "flows", "rules", "situations", "mentions", "supervise", "studies", "designs", "uidesign", "mocks", "learn", "insights", "improve"];
const context = ["sources", "wiki", "memory", "skills", "work", "search", "profiles", "items", "metrics", "topics"];
const directories = [...loops.map(name => `loops/${name}`), ...context.map(name => `context/${name}`), "adapters/channels/lark"];
const kinds = ["sources", "chats", "pages", "definitions", "people", "memory", "metrics", "search", "items", "lines", "work", "asks", "flows", "requirements", "skills", "agents", "cases", "repo-lessons", "answers", "topics"];
// 流程和界面设计按目录大小拆开；飞书消费者和定时、运行清单放一起。
const subdirectory: Record<string, string> = { "loops/flows": "context/", "loops/uidesign": "module/", "adapters/channels/lark": "module/" };
const root = new URL("../../", import.meta.url);
const declarations = await Promise.all(directories.map(async directory => {
  const file = new URL(`src/${directory}/${subdirectory[directory] ?? ""}consumers.ts`, root);
  const { consumers } = await import(file.href) as { consumers: readonly ConsumerDeclaration[] };
  return { directory, file, consumers };
}));
const all = declarations.flatMap(({ consumers }) => consumers);
const byId = (id: string) => {
  const consumer = all.find(c => c.id === id);
  expect(consumer, `缺少消费者 ${id}`).toBeDefined();
  return consumer!;
};

describe("context 消费者声明", () => {
  it("覆盖 role-catalog 全部分组和模块角色，缺失时列出角色名", () => {
    syncModules({});
    const covered = new Set(all.flatMap(c => c.roles));
    const grouped = roleGroups.flatMap(g => g.roles);
    const moduleRoles = moduleList.flatMap(m => (m.roles ?? []).map(r => r.name));
    const missing = [...new Set([...grouped, ...moduleRoles])].filter(role => !covered.has(role));
    expect(missing, `未登记消费者的角色：${missing.join("、")}`).toEqual([]);
    expect([...covered].filter(role => !(roleNames as readonly string[]).includes(role))).toEqual([]);
  });

  it("每个读写引用只使用已经登记的种类，运行种类真实存在", () => {
    const knownRuns = new Set<string>([...runKinds, ...moduleList.flatMap(m => Object.keys(m.runKinds ?? {}))]);
    const unknown: string[] = [];
    for (const c of all) {
      for (const field of ["reads", "writes"] as const) {
        expect(new Set(c[field].map(a => a.kind)).size, `${c.id}.${field} 有重复种类`).toBe(c[field].length);
        for (const access of c[field]) {
          if (!kinds.includes(access.kind)) unknown.push(`${c.id}.${field}: ${access.kind}`);
          expect(typeof access.required, `${c.id}.${field}.${access.kind}`).toBe("boolean");
        }
      }
      for (const kind of c.runs) if (!knownRuns.has(kind)) unknown.push(`${c.id}.runs: ${kind}`);
    }
    expect(unknown, unknown.join("\n")).toEqual([]);
  });

  it("按目录登记一次，并能通过种类登记表验证", () => {
    const restore = clearContextRegistryForTests();
    try {
      // 其他交办的种类声明尚未装载；本测试只验证消费者，补同 ID 的最小提供方。
      const contextDeclarations: ContextDeclaration[] = kinds.map(id => ({
        id, label: id, switchable: false, scopes: [], storage: {},
        read: { search: false, injections: [] }, write: { tools: [] },
        origin: { refs: [], reader: "test" }, version: [], maintenance: [], promotion: [],
      }));
      registerContext("test", contextDeclarations);
      for (const { directory, consumers } of declarations) registerConsumers(directory, consumers);
      validateContextRegistry();
      expect(contextConsumers()).toHaveLength(all.length);
      expect(new Set(all.map(c => c.id)).size).toBe(all.length);
    } finally {
      restore();
    }
  });

  it.each([["uidesign", "loops/uidesign"], ["mocks", "loops/mocks"], ["lark", "adapters/channels/lark"]])("%s 的消费者只从自己的模块清单贡献", (id, dir) => {
    const own = declarations.find(d => d.directory === dir)!.consumers;
    const manifest = moduleList.find(m => m.id === id)!;
    expect(manifest.consumers).toBe(own);
    expect(own.length).toBeGreaterThan(0);
    const otherIds = new Set(declarations.filter(d => d.directory !== dir).flatMap(d => d.consumers.map(c => c.id)));
    expect(own.filter(c => otherIds.has(c.id))).toEqual([]);
    expect(moduleList.filter(m => m.id !== id).flatMap(m => m.consumers ?? []).filter(c => own.some(o => o.id === c.id))).toEqual([]);
  });

  it("正式组装只由飞书开关注册群筛选、知识库归属，通用关注不随飞书关闭", () => {
    const owned = ["curate", "kb-scout"];
    try {
      for (const disabled of [[], ["lark"], []]) {
        syncModules({ modules: { disabled } });
        for (const id of owned) {
          expect(registeredContextConsumers().some(({ consumer }) => consumer.id === id)).toBe(false);
          expect(contextConsumer(id)?.owner).toBe(disabled.length ? undefined : "lark");
          expect(consumerActive(id)).toBe(!disabled.length);
        }
        expect(consumerActive("listen-triage")).toBe(true);
        expect(consumerActive("problem-follow")).toBe(true);
      }
    } finally { syncModules({}); }
  });

  it("主助手不登记页面写入，记忆、事项和技能写入可选", () => {
    const assistant = byId("chat.assistant");
    expect(assistant.writes.some(a => a.kind === "pages")).toBe(false);
    for (const kind of ["memory", "items", "skills"]) {
      expect(assistant.writes.find(a => a.kind === kind)).toEqual({ kind, required: false });
    }
    expect(assistant.writes.find(a => a.kind === "definitions")).toEqual({ kind: "definitions", required: false });
  });

  it("主助手的宿主回复登记可选聊天写入，兼容无会话的 agent 运行", () => {
    const assistant = byId("chat.assistant");
    expect(assistant.runs).toEqual(expect.arrayContaining(["ask", "agent"]));
    expect(assistant.writes.find(a => a.kind === "chats")).toEqual({ kind: "chats", required: false });
  });

  it("原型进展写回发起会话时登记可选聊天写入", () => {
    expect(byId("uidesign.prototype").writes.find(a => a.kind === "chats")).toEqual({ kind: "chats", required: false });
  });

  // 宿主直接 addMessage / deliverToThread 的其他路径，不从角色工具清单推断写入。
  it.each([
    "chat.researcher", "listen-triage", "first-look", "rule-fire", "design", "item-takeover",
    "supervise", "supervise.long-tasks", "mentions.handling", "items.lines",
    "intake.watch-trial", "intake.meetings", "work.agent-work", "improve.behavior-changes",
  ])("%s 的宿主会话记录登记可选聊天写入", id => {
    expect(byId(id).writes.find(a => a.kind === "chats")).toEqual({ kind: "chats", required: false });
  });

  it("专职记忆复核必需记忆写入，近况必需页面而保留可选输入", () => {
    expect(byId("memory-review").writes.find(a => a.kind === "memory")).toEqual({ kind: "memory", required: true });
    const state = byId("work-state");
    expect(state.reads.find(a => a.kind === "pages")).toEqual({ kind: "pages", required: true });
    for (const kind of ["people", "items", "metrics"]) expect(state.reads.find(a => a.kind === kind)).toEqual({ kind, required: false });
    expect(state.writes.find(a => a.kind === "work")).toEqual({ kind: "work", required: true });
  });

  it("无工具角色保留任务输入和宿主保存的摘要", () => {
    for (const role of ["gatekeeper", "mention-triage", "summarizer", "replay-judge", "eval-judge"]) {
      const consumers = all.filter(c => c.roles.includes(role));
      expect(consumers.length, role).toBeGreaterThan(0);
      expect(consumers.some(c => c.reads.length > 0), role).toBe(true);
    }
    expect(byId("thread-summary").writes).toEqual([{ kind: "chats", required: true }]);
    // 评分和门卫分诊保存为运行结果，不能造一个知识种类去接它们。
    for (const id of ["chat.gatekeeper", "replay-judge", "eval-judge"]) expect(byId(id).writes).toEqual([]);
  });

  it("共用角色的运行分别登记写目标，周报不写事项", () => {
    expect(byId("item-follow").writes.find(a => a.kind === "items")?.required).toBe(true);
    expect(byId("item-settle").writes.find(a => a.kind === "items")?.required).toBe(true);
    expect(byId("flow-reconcile").writes).toEqual([{ kind: "flows", required: true }]);
    expect(byId("brief").writes.some(a => a.kind === "items")).toBe(true);
    expect(byId("supervise.weekly-report").writes.some(a => a.kind === "items")).toBe(false);
    expect(byId("insights.statistics").writes).toEqual([]);
    expect(byId("req-split").writes.find(a => a.kind === "items")).toEqual({ kind: "items", required: false });
    expect(byId("rule-fire").reads.find(a => a.kind === "chats")).toEqual({ kind: "chats", required: false });
    expect(byId("review").roles).toEqual(["reviewer", "review-business", "review-arch", "review-history", "review-simplify", "review-style", "review-lead"]);
  });

  it.each(declarations)("$directory 只导入类型、导出常量，可独立原生加载", ({ file }) => {
    const source = readFileSync(file, "utf8");
    const ast = ts.createSourceFile(fileURLToPath(file), source, ts.ScriptTarget.Latest, true);
    for (const statement of ast.statements) {
      if (ts.isImportDeclaration(statement)) expect(statement.importClause?.isTypeOnly).toBe(true);
      else {
        expect(ts.isVariableStatement(statement)).toBe(true);
        if (ts.isVariableStatement(statement)) {
          expect(statement.declarationList.flags & ts.NodeFlags.Const).toBeTruthy();
          expect(statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)).toBe(true);
          for (const declaration of statement.declarationList.declarations) {
            expect(declaration.initializer && ts.isArrayLiteralExpression(declaration.initializer)).toBe(true);
          }
        }
      }
    }
    execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(file.href)})`], {
      cwd: fileURLToPath(root), timeout: 20_000, stdio: "pipe",
    });
  });
});
