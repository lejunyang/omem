import { globSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import "../../src/app/context-list.ts";
import { moduleList } from "../../src/app/module-list.ts";
import { delegatableRole } from "../../src/kernel/agent/prompt/builtin-roles.ts";
import { roleNames } from "../../src/kernel/agent/role-catalog.ts";
import { runKinds } from "../../src/kernel/agent/run/run-kinds.ts";
import { someoneWaits } from "../../src/kernel/agent/run/runs.ts";
import { DECISION_SCENES } from "../../src/kernel/asks/decision-scenes.ts";
import { contextConsumers } from "../../src/kernel/modules/context-registry.ts";
import { modelTask } from "../../src/kernel/modules/host.ts";

it("发送处的任务字面量和决策场景都已登记", () => {
  // decideScene 把场景名作为 task，批量提问还会通过常量传场景名。
  const ids = new Set(Object.keys(DECISION_SCENES));
  const senders = new Set(["askModel", "decide", "decideMany", "decideSceneMany", "judgeYesNo", "requestModelText", "recordModelSend"]);
  for (const file of globSync("src/**/*.ts")) {
    const text = readFileSync(file, "utf8");
    if (!/\btask["']?\s*:\s*["'`]|\b(searchPost|agentSend|decideScene)\s*\(/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      // 发送参数直接取值。另存为对象的只取任务标识，排除同名的中文字段说明和 context 输入类型名。
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
          && node.name.text === "task" && ts.isStringLiteralLike(node.initializer)) {
        const id = node.initializer.text;
        const call = node.parent.parent;
        if ((ts.isCallExpression(call) && senders.has(call.expression.getText(source))) || /^[a-z][\w.:-]*$/.test(id)) ids.add(id);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        if (name === "searchPost" || name === "agentSend" || name === "decideScene") {
          const arg = node.arguments[name === "decideScene" ? 1 : 2];
          if (ts.isStringLiteralLike(arg)) ids.add(arg.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect([...ids].filter(id => !modelTask(id))).toEqual([]);
});

it("按运行种类和角色枚举 Agent 启动时的任务", () => {
  const kinds = [...runKinds, ...moduleList.flatMap(m => Object.keys(m.runKinds ?? {}))];
  const consumers = contextConsumers(moduleList).map(c => c.consumer);
  // 这些运行只调度、直接请求模型、调用裸后端或已停用，自己不走 runRole。
  const withoutAgent = new Set([
    "actions-execute", "items-notice-send", "queries-preview", "agent-followup", "sync", "wake", "peer-agent", "speaking-review", "probe",
    "replay", "replay-judge", "eval", "eval-judge", "role-merge", "lark-resource-parse",
    "flow-runner", "flows-request", "flow-blocker-check", "rule-fire", "rule-script", "mention", "problem-follow", "coding-trial",
  ]);
  // 通用运行和子运行按实际调用取角色。其余用消费者登记的运行种类与角色。
  const rolesByKind: Record<string, readonly string[]> = {
    agent: [...roleNames.filter(delegatableRole), "coder", ...consumers.find(c => c.id === "review")!.roles],
    "flow-stage": roleNames, "study-trial": roleNames, "peer-trial": roleNames,
    "pair-second": ["assistant"], "pair-followup": ["assistant"], "peer-work": ["assistant"],
    "item-deadline-check": ["assistant"], "item-takeover": ["assistant"],
    "replay-arm": ["assistant"], "eval-arm": ["assistant"],
    distill: ["wiki-planner", "wiki-writer"], "wiki-resolve": ["wiki-writer"], "wiki-sweep": ["wiki-checker"],
  };
  const ids = new Set<string>();
  for (const kind of kinds) {
    if (withoutAgent.has(kind)) continue;
    const roles = rolesByKind[kind] ?? consumers.flatMap(c => c.runs.includes(kind) ? c.roles : []);
    expect(roles, kind).not.toHaveLength(0);
    // inbox.queueTurn 和 consultAgent 还会传 answer，runner.ts 对有人在等的运行只记 kind。
    const inputs = kind === "ask" || kind === "agent" ? ["{}", '{"answer":true}'] : ["{}"];
    for (const input of inputs) {
      if (someoneWaits({ kind, input })) ids.add(kind);
      else for (const role of roles) ids.add(`${kind}:${role}`);
    }
  }
  expect([...ids].filter(id => !modelTask(id))).toEqual([]);
});
